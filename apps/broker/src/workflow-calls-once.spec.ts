import { createServer, type Server } from "node:http";

import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

import {
	db,
	eq,
	ProjectKind,
	tables,
	WorkflowExecutionStatus,
} from "@meetploy/db";

import { processWorkflowExecution } from "./workflow-polling.js";

import type { AddressInfo } from "node:net";

const ID = "workflow-calls-once";
const MINUTE_MS = 60_000;

let handler: Server;
let requests: number;
/** What the handler does with each call; the last one stands for the rest. */
let answers: ("break" | "never" | number)[];
let callLimits: number[];

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return String((server.address() as AddressInfo).port);
}

async function clean() {
	await db
		.delete(tables.workflowExecution)
		.where(eq(tables.workflowExecution.workflowId, ID));
	await db.delete(tables.workflow).where(eq(tables.workflow.id, ID));
	await db.delete(tables.project).where(eq(tables.project.id, ID));
	await db.delete(tables.organization).where(eq(tables.organization.id, ID));
}

beforeEach(async () => {
	requests = 0;
	callLimits = [];
	handler = createServer((request, response) => {
		const answer = answers[Math.min(requests, answers.length - 1)];
		requests++;
		request.resume();
		if (answer === "break") {
			request.on("end", () => request.socket.destroy());
		} else if (answer !== "never") {
			response.writeHead(answer, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ success: true }));
		}
	});
	vi.stubEnv("HANDLER_HEADLESS_HOST", "");
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${await listen(handler)}`);

	await clean();
	await db.insert(tables.organization).values({ id: ID, name: ID });
	await db.insert(tables.project).values({
		id: ID,
		name: ID,
		organizationId: ID,
		deploymentUrl: `${ID}.example.test`,
		kind: ProjectKind.DYNAMIC,
	});
});

afterEach(() => {
	handler.closeAllConnections();
	handler.close();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

afterAll(clean);

/** Lets the limit of each call expire after 300 ms. */
function shortenCallLimit() {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		callLimits.push(ms);
		return timeout(300);
	});
}

/** Dispatches directly: a poll would also claim the rows of other spec files. */
async function runWorkflow(timeoutS: number | null = null) {
	await db
		.insert(tables.workflow)
		.values({ id: ID, name: ID, organizationId: ID, timeoutS });
	const [execution] = await db
		.insert(tables.workflowExecution)
		.values({
			workflowId: ID,
			workflowName: ID,
			deploymentHost: `${ID}.example.test`,
			sourceProjectId: ID,
		})
		.returning();
	await processWorkflowExecution(execution);
	return await db.query.workflowExecution.findFirst({
		where: { id: execution.id },
	});
}

test.each([
	[null, 10.5],
	[3600, 60.5],
])(
	"a workflow with a timeout of %s s fails after one call of %s minutes",
	async (timeoutS, limitMinutes) => {
		answers = ["never"];
		shortenCallLimit();

		const execution = await runWorkflow(timeoutS);

		expect(callLimits).toEqual([limitMinutes * MINUTE_MS]);
		expect(requests).toBe(1);
		expect(execution?.status).toBe(WorkflowExecutionStatus.FAILED);
	},
	30_000,
);

test("a call that is cut off is not repeated, and the workflow goes on", async () => {
	answers = ["break", 200];

	const execution = await runWorkflow();

	expect(requests).toBe(1);
	expect(execution?.status).toBe(WorkflowExecutionStatus.RUNNING);
	expect(execution?.errorMessage).toBeNull();
}, 30_000);

test.each([502, 503, 504])("a call is repeated after a %i", async (status) => {
	answers = [status, 200];

	await runWorkflow();

	expect(requests).toBe(2);
});

test("a call is repeated until a handler can be reached", async () => {
	answers = [200];
	const { HANDLER_URL } = process.env;
	const gone = createServer();
	const port = await listen(gone);
	await new Promise((resolve) => gone.close(resolve));
	vi.stubEnv("HANDLER_URL", `http://127.0.0.1:${port}`);
	setTimeout(() => vi.stubEnv("HANDLER_URL", HANDLER_URL), 500);

	await runWorkflow();

	expect(requests).toBe(1);
});
