// Work that is due while a handler stops, with real broker and handler
// processes. DNS still names the stopping handler, as it does for a while in a
// cluster.

import { afterEach, beforeEach, expect, test } from "vitest";

import { db, tables } from "@meetploy/db";

import {
	type Broker,
	createScope,
	killBrokers,
	startBroker,
	startServices,
	type Services,
	wait,
} from "./broker-process.test-helpers.js";
import {
	type Handler,
	type Handlers,
	type NameServer,
	startHandlers,
	startNameServer,
} from "./handler-process.test-helpers.js";

const OLD_IP = "127.0.0.2";
const NEW_IP = "127.0.0.3";
const WORK_MS = 1_000;
const LONG_WORK_MS = 8_000;
const KINDS = ["cron", "queue", "timer", "workflow"] as const;

const scope = createScope("handler-stopping");

const WORKER = `
const run = async (env, id, ms) => {
	await env.DB.prepare("start " + id).run();
	await new Promise((resolve) => setTimeout(resolve, ms));
	await env.DB.prepare("end " + id).run();
};
export default {
	fetch: () => new Response("ok"),
	scheduled: (event, env) => run(env, "cron", ${String(WORK_MS)}),
	message: (event, env) => run(env, event.id, ${String(WORK_MS)}),
	timer: (event, env) => run(env, event.id, ${String(WORK_MS)}),
	workflows: {
		"handler-stopping": {
			handler: ({ input, env, step }) => step.run("step", () => run(env, input.id, input.ms)),
		},
	},
};`;

let broker: Broker;
let nameServer: NameServer;
let services: Services;
let handlers: Handlers;
let oldHandler: Handler;

async function addWorkflow(id: string, ms: number): Promise<void> {
	await db.insert(tables.workflowExecution).values({
		id,
		workflowId: scope.workflowId,
		sourceProjectId: scope.projectId,
		sourceDeploymentId: scope.deploymentId,
		workflowName: "handler-stopping",
		deploymentHost: scope.deploymentHost,
		input: { id, ms },
	});
}

/** One cron run, queue message, timer and workflow, all due now. */
async function addWork(): Promise<void> {
	const now = new Date();
	const onceADay = [
		now.getUTCSeconds(),
		now.getUTCMinutes(),
		now.getUTCHours(),
	];
	await Promise.all([
		db.insert(tables.projectCronBinding).values({
			id: "handler-stopping-cron",
			projectId: scope.projectId,
			bindingName: "cron",
			cronExpression: `${onceADay.join(" ")} * * *`,
		}),
		scope.addMessages(["queue"]),
		scope.addTimers(["timer"]),
		addWorkflow("workflow", WORK_MS),
	]);
}

const starts = (id: string) =>
	handlers.effects
		.filter(({ statement }) => statement === `start ${id}`)
		.map(({ handler }) => handler);

async function until(check: () => boolean, timeout: number): Promise<void> {
	const deadline = Date.now() + timeout;
	while (!check() && Date.now() < deadline) {
		await wait(20);
	}
}

/** Where each kind ran, and what Ploy recorded about it. */
async function results() {
	const [cronRuns, messages, timers, workflow] = await Promise.all([
		db.query.cronExecution.findMany({
			where: { projectCronBindingId: "handler-stopping-cron" },
		}),
		db.query.queueMessage.findMany({ where: { id: "queue" } }),
		db.query.timerEntry.findMany({ where: { id: "timer" } }),
		db.query.workflowExecution.findMany({ where: { id: "workflow" } }),
	]);
	return {
		cron: { ran: starts("cron"), status: cronRuns.map((run) => run.status) },
		queue: {
			ran: starts("queue"),
			status: messages.map((message) => message.status),
			attempts: messages.map((message) => message.attempt),
		},
		timer: {
			ran: starts("timer"),
			status: timers.map((timer) => timer.status),
		},
		workflow: {
			ran: starts("workflow"),
			status: workflow.map((execution) => execution.status),
		},
	};
}

const allRanOnceOn = (handler: string) => ({
	cron: { ran: [handler], status: ["completed"] },
	queue: { ran: [handler], status: ["acknowledged"], attempts: [1] },
	timer: { ran: [handler], status: ["fired"] },
	workflow: { ran: [handler], status: ["completed"] },
});

beforeEach(async () => {
	await scope.create();
	handlers = await startHandlers({
		worker: WORKER,
		resolved: {
			projectId: scope.projectId,
			deploymentId: scope.deploymentId,
			organizationId: scope.organizationId,
			projectKind: "dynamic",
			databaseBindings: [{ bindingName: "DB", databaseId: "database" }],
			queueBindings: [
				{
					bindingName: "QUEUE",
					queueId: scope.queueId,
					queueName: "handler-stopping",
				},
			],
			timerBindings: [
				{
					bindingName: "TIMER",
					timerId: scope.timerId,
					timerName: "handler-stopping",
				},
			],
			workflowBindings: [
				{
					bindingName: "WORKFLOW",
					workflowId: scope.workflowId,
					workflowName: "handler-stopping",
				},
			],
		},
	});
	nameServer = await startNameServer();
	nameServer.addresses = [OLD_IP];
	services = await startServices(scope.deploymentHost);
	broker = await startBroker(services, {
		...nameServer.env,
		HANDLER_HEADLESS_HOST: "handlers.test",
		HANDLER_INTERNAL_PORT: String(handlers.internalPort),
		HANDLER_URL: `http://${NEW_IP}:${String(handlers.internalPort)}`,
	});
	[oldHandler] = await Promise.all([
		handlers.start("old", OLD_IP, broker.url),
		handlers.start("new", NEW_IP, broker.url),
	]);
}, 60_000);

afterEach(async () => {
	await killBrokers();
	handlers.close();
	services.close();
	nameServer.close();
	await scope.remove();
});

// 127.0.0.2 and 127.0.0.3 exist on Linux only, and so does /proc.
const onLinux = test.skipIf(process.platform !== "linux");

onLinux(
	"work that reaches a stopping, still busy handler runs at once on another one",
	async () => {
		await addWorkflow("other", LONG_WORK_MS);
		await until(() => starts("other").length > 0, 10_000);
		oldHandler.kill("SIGTERM");
		await wait(200);

		await addWork();
		await until(() => KINDS.every((kind) => starts(kind).length > 0), 4_000);
		const ranWhileOldWasStopping = oldHandler.isRunning();
		await wait(WORK_MS * 2);

		expect(await results()).toEqual(allRanOnceOn("new"));
		expect(ranWhileOldWasStopping).toBe(true);

		// The work it had goes on to its end, and then it exits.
		expect(await oldHandler.exited).toEqual({ code: 0, signal: null });
		expect(handlers.effects).toContainEqual({
			handler: "old",
			statement: "end other",
		});
		await wait(WORK_MS);
		expect(await results()).toEqual(allRanOnceOn("new"));
		expect(starts("other")).toEqual(["old"]);
	},
);

onLinux(
	"work that a handler has when it is told to stop is finished there",
	async () => {
		await addWork();
		await until(() => KINDS.every((kind) => starts(kind).length > 0), 10_000);
		oldHandler.kill("SIGTERM");

		expect(await oldHandler.exited).toEqual({ code: 0, signal: null });
		await wait(WORK_MS);
		expect(await results()).toEqual(allRanOnceOn("old"));
	},
);
