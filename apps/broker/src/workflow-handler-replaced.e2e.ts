// A workflow step whose handler goes away while it runs, with real broker and
// handler processes.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { db, eq, tables } from "@meetploy/db";

import {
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

const OLD_IP = "127.0.0.4";
const NEW_IP = "127.0.0.5";
const STEP_LIMIT_S = 4;

const scope = createScope("handler-replaced");

const WORKER = `
export default {
	fetch: () => new Response("ok"),
	workflows: {
		"handler-replaced": {
			handler: async ({ input, env, step }) => {
				await step.run("charge", async () => {
					await env.DB.prepare("start charge").run();
					await new Promise((resolve) => setTimeout(resolve, input.ms));
					await env.DB.prepare("end charge").run();
				});
				await step.run("email", () => env.DB.prepare("start email").run());
			},
		},
	},
};`;

let directory: string;
let nameServer: NameServer;
let services: Services;
let handlers: Handlers;
let oldHandler: Handler;

async function runWorkflow(ms: number): Promise<void> {
	await db.insert(tables.workflowExecution).values({
		id: scope.workflowId,
		workflowId: scope.workflowId,
		sourceProjectId: scope.projectId,
		sourceDeploymentId: scope.deploymentId,
		workflowName: "handler-replaced",
		deploymentHost: scope.deploymentHost,
		input: { ms },
	});
	await vi.waitFor(
		() => {
			expect(effects()).toEqual(["old: start charge"]);
		},
		{ timeout: 10_000 },
	);
}

const effects = () =>
	handlers.effects.map(({ handler, statement }) => `${handler}: ${statement}`);

const readExecution = async () =>
	await db.query.workflowExecution.findFirst({
		where: { id: scope.workflowId },
	});

const readSteps = async () =>
	await db.query.workflowStepExecution.findMany({
		where: { workflowExecutionId: scope.workflowId },
		orderBy: { stepIndex: "asc" },
	});

beforeEach(async () => {
	await scope.create();
	await db
		.update(tables.workflow)
		.set({ stepTimeoutS: STEP_LIMIT_S })
		.where(eq(tables.workflow.id, scope.workflowId));

	// An entrypoint that leaves the internal port to workerd ignores its address.
	directory = mkdtempSync(join(tmpdir(), "ploy-workerd-"));
	const workerd = join(directory, "workerd");
	const binary =
		process.env.WORKERD_BIN ??
		join(import.meta.dirname, "../../handler/node_modules/workerd/bin/workerd");
	writeFileSync(
		workerd,
		`#!/bin/sh
case " $* " in
*" --socket-fd "*) ;;
*) set -- "$@" --socket-addr "internal=$HANDLER_INTERNAL_ADDR" ;;
esac
exec "${binary}" "$@"
`,
	);
	chmodSync(workerd, 0o755);
	vi.stubEnv("WORKERD_BIN", workerd);

	handlers = await startHandlers({
		worker: WORKER,
		resolved: {
			projectId: scope.projectId,
			deploymentId: scope.deploymentId,
			organizationId: scope.organizationId,
			projectKind: "dynamic",
			databaseBindings: [{ bindingName: "DB", databaseId: "database" }],
			workflowBindings: [
				{
					bindingName: "WORKFLOW",
					workflowId: scope.workflowId,
					workflowName: "handler-replaced",
				},
			],
		},
	});
	nameServer = await startNameServer();
	nameServer.addresses = [OLD_IP];
	services = await startServices(scope.deploymentHost);
	const broker = await startBroker(services, {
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
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
	await scope.remove();
});

// 127.0.0.4 and 127.0.0.5 exist on Linux only.
const onLinux = test.skipIf(process.platform !== "linux");

onLinux(
	"a step that is cut off runs once, and fails with the reason",
	async () => {
		await runWorkflow(60_000);
		oldHandler.kill("SIGTERM");
		await wait(500);
		expect(oldHandler.isRunning()).toBe(true);
		// The time a stopping handler is given has ended.
		oldHandler.kill("SIGKILL");
		nameServer.addresses = [NEW_IP];

		await vi.waitFor(async () => {
			const [step] = await readSteps();
			expect(step.status).toBe("running");
			expect(step.errorMessage).toMatch(/^Cut off: .*handler was stopped/);
		});
		await vi.waitFor(
			async () => {
				expect((await readExecution())?.status).toBe("failed");
			},
			{ timeout: 30_000, interval: 200 },
		);

		const reason = /was cut off: .*handler was stopped.*not started again/;
		const [step, ...others] = await readSteps();
		expect(step.status).toBe("failed");
		expect(step.errorMessage).toMatch(reason);
		expect((await readExecution())?.errorMessage).toMatch(reason);
		expect(others).toEqual([]);
		await wait(2_000);
		expect(effects()).toEqual(["old: start charge"]);
	},
);

onLinux(
	"a step that its stopping handler can finish is kept, and the next one runs elsewhere",
	async () => {
		await runWorkflow(2_000);
		oldHandler.kill("SIGTERM");
		nameServer.addresses = [NEW_IP];

		await vi.waitFor(
			async () => {
				expect((await readExecution())?.status).toBe("completed");
			},
			{ timeout: 30_000, interval: 200 },
		);
		expect(await oldHandler.exited).toEqual({ code: 0, signal: null });
		expect(effects()).toEqual([
			"old: start charge",
			"old: end charge",
			"new: start email",
		]);
	},
);
