import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	MessageStatus,
	WorkflowExecutionStatus,
	WorkflowStepExecutionStatus,
} from "@meetploy/db";
import { ATTRIBUTION_HEADERS } from "@meetploy/shared";

import {
	type Broker,
	call,
	createScope,
	type HandlerCall,
	killBrokers,
	type Services,
	startBroker,
	startServices,
} from "./broker-process.test-helpers.js";

const scope = createScope("memory-limit");
// Longer than the 7 seconds that the retries of one dispatch take.
const PAUSE_MS = 12_000;
const STOPPED_TEXT = "Worker exceeded its memory limit.\n";

const answer = (errorCode: string, text: string) =>
	new Response(text, {
		status: 503,
		headers: { [ATTRIBUTION_HEADERS.error_code]: errorCode },
	});
const stopped = () => answer("memory_limit_exceeded", STOPPED_TEXT);
const paused = () => answer("memory_limit_paused", "Paused for a moment.\n");

// The handler's side of this contract is in apps/handler/src/serve.spec.ts.
describe("jobs of a worker at its memory limit", () => {
	let services: Services;
	let broker: Broker;

	const step = (path: string, executionId: string, body: object = {}) =>
		call(`${broker.url}/workflow/step/${path}`, {
			executionId,
			stepName: "one",
			stepIndex: 0,
			...body,
		});

	/** Runs the workflow's only step to its end. */
	async function complete({ id }: HandlerCall) {
		await step("start", id);
		await step("complete", id, { output: 1 });
		await call(`${broker.url}/workflow/complete`, { executionId: id });
		return { success: true };
	}

	async function workflow() {
		const execution = await db.query.workflowExecution.findFirst({
			where: { id: "memory-workflow" },
		});
		const steps = await db.query.workflowStepExecution.findMany({
			where: { workflowExecutionId: "memory-workflow" },
		});
		return {
			status: execution?.status,
			errorMessage: execution?.errorMessage ?? null,
			steps: steps.map(({ status }) => status),
		};
	}

	const COMPLETED = {
		status: WorkflowExecutionStatus.COMPLETED,
		errorMessage: null,
		steps: [WorkflowStepExecutionStatus.COMPLETED],
	};

	const until = (check: () => Promise<void>, timeout = 40_000) =>
		vi.waitFor(check, { timeout, interval: 200 });

	beforeAll(async () => {
		services = await startServices(scope.deploymentHost);
	});

	beforeEach(async () => {
		services.calls.length = 0;
		await scope.create();
		broker = await startBroker(services);
	});

	afterEach(async () => {
		await killBrokers();
		await scope.remove();
	});

	afterAll(() => services.close());

	test("a workflow that is stopped beside another request completes", async () => {
		services.respond = async (delivery) => {
			if (services.calls.length === 1) {
				await step("start", delivery.id);
				return stopped();
			}
			return await complete(delivery);
		};
		await scope.addWorkflows(["memory-workflow"]);

		await until(async () => expect(await workflow()).toEqual(COMPLETED));
		expect(services.calls).toHaveLength(2);
	});

	test.each([
		["arrives during a pause", 0],
		["is stopped in a step and then paused", 1],
	])(
		"a workflow that %s completes after it",
		async (_name, stops) => {
			let pausedUntil = 0;
			services.respond = async (delivery) => {
				if (services.calls.length <= stops) {
					await step("start", delivery.id);
					return stopped();
				}
				pausedUntil ||= Date.now() + PAUSE_MS;
				return Date.now() < pausedUntil ? paused() : await complete(delivery);
			};
			await scope.addWorkflows(["memory-workflow"]);

			await until(async () => expect(await workflow()).toEqual(COMPLETED));
			expect(Date.now()).toBeGreaterThan(pausedUntil);
			// It waits instead of asking all the time.
			expect(services.calls.length).toBeLessThanOrEqual(stops + 5);
		},
		60_000,
	);

	test("a step that may still run is not started again after a pause", async () => {
		services.respond = async ({ id }) => {
			if (services.calls.length === 1) {
				await step("start", id);
				return 502;
			}
			return paused();
		};
		await scope.addWorkflows(["memory-workflow"]);

		await until(async () =>
			expect((await workflow()).status).toBe(WorkflowExecutionStatus.FAILED),
		);
		expect((await workflow()).steps).toEqual([
			WorkflowStepExecutionStatus.RUNNING,
		]);
		expect(services.calls).toHaveLength(4);
	}, 60_000);

	test("a workflow that fills the memory itself fails and says why", async () => {
		let stops = 0;
		services.respond = async () => {
			// Every stop after the first one is followed by a pause.
			if (services.calls.length > 2 && services.calls.length % 2 === 1) {
				return paused();
			}
			stops++;
			return stopped();
		};
		await scope.addWorkflows(["memory-workflow"]);

		await until(async () =>
			expect((await workflow()).status).toBe(WorkflowExecutionStatus.FAILED),
		);
		expect((await workflow()).errorMessage).toContain(STOPPED_TEXT.trim());
		expect(stops).toBe(4);
	}, 60_000);

	test("a queue message keeps its attempts during a pause", async () => {
		let pausedUntil = 0;
		services.respond = async () => {
			pausedUntil ||= Date.now() + PAUSE_MS;
			return Date.now() < pausedUntil ? paused() : { success: true };
		};
		await scope.addMessages(["memory-message"]);

		await until(async () => {
			const message = await db.query.queueMessage.findFirst({
				where: { id: "memory-message" },
			});
			expect(message).toMatchObject({
				status: MessageStatus.ACKNOWLEDGED,
				attempt: 1,
			});
		});
		expect(services.calls.length).toBeLessThanOrEqual(5);
	}, 60_000);
});
