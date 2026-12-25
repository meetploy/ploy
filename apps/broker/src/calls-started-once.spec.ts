import dns from "node:dns";
import { createServer, type Server } from "node:http";

import { Agent, setGlobalDispatcher } from "undici";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	CronExecutionStatus,
	db,
	eq,
	MessageStatus,
	OrganizationPlan,
	ProjectKind,
	tables,
	TimerEntryStatus,
} from "@meetploy/db";
import {
	handlerInternalFetch,
	resetHandlerPodCache,
	triggerCronBinding,
} from "@meetploy/tools";

import { processQueueMessage } from "./queue-polling.js";
import { processTimerEntry } from "./timer-polling.js";
import { processWorkflowExecution } from "./workflow-polling.js";

const ID = "calls-started-once";
const HOST = `${ID}.example.test`;
const MINUTE_MS = 60_000;
/** Stands in for the 300 s that Node's own fetch waits for response headers. */
const NODE_LIMIT_MS = 500;
const LONGER_THAN_NODE_LIMIT_MS = 2_500;

let handler: Server;
let requests: number;
let answerAfterMs: number | "break" | "never";
let setLimits: number[];

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as { port: number }).port;
}

async function closedPort(): Promise<number> {
	const server = createServer();
	const port = await listen(server);
	await new Promise((resolve) => server.close(resolve));
	return port;
}

function setNodeLimit(headersTimeout: number) {
	setGlobalDispatcher(new Agent({ headersTimeout }));
}

/** Lets every limit that a caller sets itself expire after 300 ms. */
function shortenOwnLimits() {
	setNodeLimit(MINUTE_MS);
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		setLimits.push(ms);
		return timeout(300);
	});
}

async function clean() {
	await db
		.delete(tables.queueMessage)
		.where(eq(tables.queueMessage.queueId, ID));
	await db.delete(tables.timerEntry).where(eq(tables.timerEntry.timerId, ID));
	await db
		.delete(tables.workflowExecution)
		.where(eq(tables.workflowExecution.workflowId, ID));
	await db.delete(tables.queue).where(eq(tables.queue.id, ID));
	await db.delete(tables.timer).where(eq(tables.timer.id, ID));
	await db.delete(tables.workflow).where(eq(tables.workflow.id, ID));
	await db.delete(tables.project).where(eq(tables.project.id, ID));
	await db.delete(tables.organization).where(eq(tables.organization.id, ID));
}

beforeEach(async () => {
	requests = 0;
	answerAfterMs = LONGER_THAN_NODE_LIMIT_MS;
	setLimits = [];
	setNodeLimit(NODE_LIMIT_MS);

	handler = createServer((request, response) => {
		requests++;
		request.resume();
		if (answerAfterMs === "break") {
			request.on("end", () => request.socket.destroy());
		} else if (answerAfterMs !== "never") {
			setTimeout(() => {
				response.setHeader("Content-Type", "application/json");
				response.end(JSON.stringify({ success: true }));
			}, answerAfterMs);
		}
	});
	const port = await listen(handler);
	// One pod, then the service address: a second start is a second request.
	vi.stubEnv("HANDLER_HEADLESS_HOST", "pods.example.test");
	vi.stubEnv("HANDLER_INTERNAL_PORT", String(port));
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${String(port)}`);
	resetHandlerPodCache();
	vi.spyOn(dns.promises, "resolve4").mockResolvedValue(["127.0.0.1"]);

	await clean();
	await db
		.insert(tables.organization)
		.values({ id: ID, name: ID, plan: OrganizationPlan.PRO });
	await db.insert(tables.project).values({
		id: ID,
		name: ID,
		organizationId: ID,
		deploymentUrl: HOST,
		kind: ProjectKind.DYNAMIC,
	});
});

afterEach(() => {
	handler.closeAllConnections();
	handler.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

afterAll(async () => {
	setGlobalDispatcher(new Agent());
	await clean();
});

async function runCron() {
	const [binding] = await db
		.insert(tables.projectCronBinding)
		.values({
			projectId: ID,
			bindingName: "TICK",
			cronExpression: "* * * * *",
		})
		.returning();
	return await triggerCronBinding(binding);
}

/** Delivers directly: the poll would also claim the rows of other spec files. */
async function deliverMessage() {
	await db
		.insert(tables.queue)
		.values({ id: ID, name: ID, organizationId: ID });
	const [message] = await db
		.insert(tables.queueMessage)
		.values({
			queueId: ID,
			payload: {},
			deploymentHost: HOST,
			sourceProjectId: ID,
			status: MessageStatus.PROCESSING,
			attempt: 1,
			visibleAt: new Date(Date.now() + MINUTE_MS),
		})
		.returning();
	await processQueueMessage({
		...message,
		queueName: ID,
		maxAttempts: 3,
		visibilityTimeoutSeconds: 30,
	});
	return await db.query.queueMessage.findFirst({ where: { id: message.id } });
}

/** Fires directly; the entry is not due, so no poll claims it as well. */
async function fireTimer() {
	const [timer] = await db
		.insert(tables.timer)
		.values({ id: ID, name: ID, organizationId: ID })
		.returning();
	const [entry] = await db
		.insert(tables.timerEntry)
		.values({
			id: ID,
			timerId: ID,
			deploymentHost: HOST,
			sourceProjectId: ID,
			scheduledTime: new Date(Date.now() + 60 * MINUTE_MS),
			claimedAt: new Date(),
		})
		.returning();
	await processTimerEntry({ ...entry, timer });
	return await db.query.timerEntry.findFirst({ where: { id: ID } });
}

test("a cron run that outlasts Node's own limit is started once", async () => {
	const run = await runCron();

	expect(requests).toBe(1);
	expect(run.status).toBe(CronExecutionStatus.COMPLETED);
});

test("a cron run whose connection breaks after sending is not started again", async () => {
	answerAfterMs = "break";

	const run = await runCron();

	expect(requests).toBe(1);
	expect(run.status).toBe(CronExecutionStatus.FAILED);
});

test("a cron run moves on from a pod that is gone", async () => {
	answerAfterMs = 0;
	vi.stubEnv("HANDLER_INTERNAL_PORT", String(await closedPort()));

	const run = await runCron();

	expect(requests).toBe(1);
	expect(run.status).toBe(CronExecutionStatus.COMPLETED);
});

test("a call does not fail on a connection that the pod has just closed", async () => {
	answerAfterMs = 0;
	handler.on("connection", (socket) => {
		// Like a pod that closes an idle connection as the next call arrives.
		let calls = 0;
		handler.on("request", (request) => {
			if (request.socket === socket && ++calls > 1) {
				socket.destroy();
			}
		});
	});

	const path = "/_ploy/timer/fire";
	const init = { signal: AbortSignal.timeout(5_000) };
	for (let call = 1; call <= 3; call++) {
		const response = await handlerInternalFetch(HOST, path, init);
		expect(await response.json()).toEqual({ success: true });
	}
	expect(requests).toBe(3);
});

test("a cron run that never answers fails after its own limit", async () => {
	answerAfterMs = "never";
	shortenOwnLimits();

	const run = await runCron();

	expect(setLimits).toEqual([60 * MINUTE_MS]);
	expect(requests).toBe(1);
	expect(run.status).toBe(CronExecutionStatus.FAILED);
	expect(run.errorMessage).toContain("TimeoutError");
}, 8_000);

test("a queue message that outlasts Node's own limit is delivered once", async () => {
	const message = await deliverMessage();

	expect(requests).toBe(1);
	expect(message?.status).toBe(MessageStatus.ACKNOWLEDGED);
});

test("a queue delivery that never answers is retried after its own limit", async () => {
	answerAfterMs = "never";
	shortenOwnLimits();

	const message = await deliverMessage();

	expect(setLimits).toEqual([30 * MINUTE_MS]);
	expect(requests).toBe(1);
	expect(message?.status).toBe(MessageStatus.PENDING);
	expect(message?.lastError).toContain("timeout");
}, 8_000);

test("a timer that outlasts Node's own limit is fired once", async () => {
	const entry = await fireTimer();

	expect(requests).toBe(1);
	expect(entry?.status).toBe(TimerEntryStatus.FIRED);
});

test("a timer that never answers is retried after its own limit", async () => {
	answerAfterMs = "never";
	shortenOwnLimits();

	const entry = await fireTimer();

	expect(setLimits).toEqual([30 * MINUTE_MS]);
	expect(requests).toBe(1);
	expect(entry?.status).toBe(TimerEntryStatus.PENDING);
	expect(entry?.scheduledTime.getTime()).toBeLessThan(Date.now() + MINUTE_MS);
}, 8_000);

test("a workflow call that outlasts Node's own limit is sent once", async () => {
	await db
		.insert(tables.workflow)
		.values({ id: ID, name: ID, organizationId: ID });
	const [execution] = await db
		.insert(tables.workflowExecution)
		.values({
			workflowId: ID,
			workflowName: ID,
			deploymentHost: HOST,
			sourceProjectId: ID,
		})
		.returning();

	await processWorkflowExecution(execution);

	expect(requests).toBe(1);
});
