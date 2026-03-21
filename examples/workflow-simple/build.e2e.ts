import { access, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db, WorkflowExecutionStatus } from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

function extractStoredStepInput(value: unknown): unknown {
	if (
		typeof value === "object" &&
		value !== null &&
		"__ployStepIo" in value &&
		(value as { __ployStepIo?: unknown }).__ployStepIo === true
	) {
		return (value as { input?: unknown }).input ?? null;
	}

	return null;
}

function extractStoredRetryAttempts(value: unknown): Array<{
	attempt: number;
	errorMessage: string;
	durationMs?: number | null;
}> {
	if (
		typeof value === "object" &&
		value !== null &&
		"__ployStepIo" in value &&
		(value as { __ployStepIo?: unknown }).__ployStepIo === true &&
		Array.isArray((value as { retryAttempts?: unknown }).retryAttempts)
	) {
		return (
			value as {
				retryAttempts: Array<{
					attempt: number;
					errorMessage: string;
					durationMs?: number | null;
				}>;
			}
		).retryAttempts;
	}

	return [];
}

interface StoredWorkflowLiveLog {
	message: {
		message?: string;
		payload?: unknown;
	};
	metadata?: {
		source?: string;
		workflow?: {
			workflowExecutionId?: string;
			workflowId?: string;
			workflowName?: string;
		};
	};
}

// Helper to wait for workflow completion
async function waitForWorkflowCompletion(
	executionId: string,
	timeoutMs = 30000,
): Promise<typeof db.query.workflowExecution.$inferSelect | null> {
	const startTime = Date.now();
	while (Date.now() - startTime < timeoutMs) {
		const execution = await db.query.workflowExecution.findFirst({
			where: { id: executionId },
		});
		if (
			execution &&
			(execution.status === WorkflowExecutionStatus.COMPLETED ||
				execution.status === WorkflowExecutionStatus.FAILED)
		) {
			return execution;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
	}
	return null;
}

async function waitForWorkflowLogs(
	deploymentId: string,
	workflowExecutionId: string,
	predicate: (logs: StoredWorkflowLiveLog[]) => boolean,
	timeoutMs = 15000,
): Promise<StoredWorkflowLiveLog[]> {
	const startTime = Date.now();
	while (Date.now() - startTime < timeoutMs) {
		const logs = (await db.query.liveLog.findMany({
			where: { deploymentId },
		})) as StoredWorkflowLiveLog[];
		const workflowLogs = logs.filter(
			(log) =>
				log.metadata?.workflow?.workflowExecutionId === workflowExecutionId,
		);
		if (predicate(workflowLogs)) {
			return workflowLogs;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 500);
		});
	}

	throw new Error(
		`Timed out waiting for logs for workflow execution ${workflowExecutionId}`,
	);
}

describe("workflow-simple build", () => {
	const ctx = createE2EContext({
		testSuiteName: "workflow-simple",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("builds workflow worker project", async () => {
		try {
			await rm(ctx.distDir, { recursive: true, force: true });
		} catch {
			// Ignore if doesn't exist
		}

		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});

		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);
		expect(result.outputDir).toBe(ctx.distDir);

		await expect(access(result.outputDir)).resolves.toBeUndefined();

		const indexPath = join(result.outputDir, "index.js");
		await expect(access(indexPath)).resolves.toBeUndefined();
	}, 120000);

	test("deploys and serves root endpoint", async () => {
		const result = await buildFromDirectory({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);

		const uploadResult = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);

		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);

		const response = await fetch(ctx.testConfig.deploymentBaseUrl);

		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("Workflow Simple Example");
		expect(text).toContain("/trigger-failing");
	}, 120000);

	test("triggers workflow via /trigger endpoint", async () => {
		const response = await fetch(`${ctx.testConfig.deploymentBaseUrl}/trigger`);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.executionId).toBeDefined();
		expect(typeof data.executionId).toBe("string");
		expect(data.input).toMatchObject({
			orderId: expect.stringMatching(/^order-/),
			customerId: "cust_demo_42",
			amount: 99.99,
			priority: "expedited",
		});
		expect(data.note).toContain("per-step input/output snapshots");

		// Verify execution was created in database
		const execution = await db.query.workflowExecution.findFirst({
			where: { id: data.executionId },
		});
		expect(execution).toBeDefined();
		expect(execution?.input).toEqual(data.input);
	}, 30000);

	test("triggers failing workflow via /trigger-failing endpoint", async () => {
		const response = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/trigger-failing`,
		);

		expect(response.status).toBe(200);
		const data = await response.json();
		expect(data.executionId).toBeDefined();
		expect(typeof data.executionId).toBe("string");
		expect(data.input).toMatchObject({
			orderId: expect.stringMatching(/^failed-order-/),
			customerId: "cust_demo_42",
			amount: 99.99,
			priority: "overnight",
		});
		expect(data.note).toContain("always fails");

		const execution = await db.query.workflowExecution.findFirst({
			where: { id: data.executionId },
		});
		expect(execution).toBeDefined();
		expect(execution?.input).toEqual(data.input);
	}, 30000);

	test("gets workflow status via /status/:id endpoint", async () => {
		// First trigger a workflow
		const triggerResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/trigger`,
		);
		expect(triggerResponse.status).toBe(200);
		const { executionId } = await triggerResponse.json();

		// Then get its status
		const statusResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/status/${executionId}`,
		);

		expect(statusResponse.status).toBe(200);
		const execution = await statusResponse.json();
		expect(execution.id).toBe(executionId);
		expect(execution.status).toBeDefined();
		expect(["pending", "running", "completed", "failed"]).toContain(
			execution.status,
		);
	}, 30000);

	test("cancels workflow via /cancel/:id endpoint", async () => {
		// First trigger a workflow
		const triggerResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/trigger`,
		);
		expect(triggerResponse.status).toBe(200);
		const { executionId } = await triggerResponse.json();

		// Then cancel it
		const cancelResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/cancel/${executionId}`,
		);

		expect(cancelResponse.status).toBe(200);
		const data = await cancelResponse.json();
		expect(data.cancelled).toBe(true);

		// Verify execution was cancelled in database
		const execution = await db.query.workflowExecution.findFirst({
			where: { id: executionId },
		});
		expect(execution).toBeDefined();
		expect(execution?.status).toBe("cancelled");
	}, 30000);

	test("workflow executes and completes with steps", async () => {
		// Trigger a workflow
		const triggerResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/trigger`,
		);
		expect(triggerResponse.status).toBe(200);
		const { executionId } = await triggerResponse.json();

		// Wait for workflow to complete
		const execution = await waitForWorkflowCompletion(executionId);
		expect(execution).not.toBeNull();
		expect(execution?.status).toBe(WorkflowExecutionStatus.COMPLETED);

		// Verify output
		expect(execution?.output).toBeDefined();
		const output = execution?.output as {
			orderId: string;
			customerId: string;
			invoiceId: string;
			paymentId: string;
			trackingNumber: string;
			carrier: string;
		};
		expect(output.orderId).toMatch(/^order-/);
		expect(output.customerId).toBe("cust_demo_42");
		expect(output.invoiceId).toMatch(/^inv_/);
		expect(output.paymentId).toMatch(/^pay_/);
		expect(output.trackingNumber).toMatch(/^TRACK_/);
		expect(output.carrier).toBe("UPS");

		// Verify step executions were recorded
		const steps = await db.query.workflowStepExecution.findMany({
			where: { workflowExecutionId: executionId },
			orderBy: (t, { asc }) => asc(t.stepIndex),
		});
		expect(steps.length).toBeGreaterThan(0);

		// Check for validation step
		const validateStep = steps.find((s) => s.stepName === "validate_order");
		expect(validateStep).toBeDefined();
		expect(validateStep?.status).toBe("completed");
		expect(extractStoredStepInput(validateStep?.output)).toEqual({
			order: {
				orderId: output.orderId,
				customerId: "cust_demo_42",
				amount: 99.99,
				priority: "expedited",
			},
			checks: ["orderId", "customerId", "amount", "priority"],
		});

		const invoiceStep = steps.find((s) => s.stepName === "build_invoice");
		expect(invoiceStep).toBeDefined();
		expect(invoiceStep?.status).toBe("completed");

		const paymentStep = steps.find((s) => s.stepName === "charge_payment");
		expect(paymentStep).toBeDefined();
		expect(paymentStep?.status).toBe("completed");
		expect(paymentStep?.attempt).toBe(2);
		expect(paymentStep?.maxRetries).toBe(2);

		// Check for fulfillment step
		const fulfillStep = steps.find((s) => s.stepName === "fulfill_order");
		expect(fulfillStep).toBeDefined();
		expect(fulfillStep?.status).toBe("completed");
	}, 60000);

	test("persists workflow logs with worker source metadata while keeping wrapper logs untagged", async () => {
		const orderId = `log-check-${Date.now()}`;
		const triggerResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/trigger?orderId=${orderId}&customerId=cust_log_test&amount=149.5&priority=overnight`,
		);
		expect(triggerResponse.status).toBe(200);
		const { executionId } = (await triggerResponse.json()) as {
			executionId: string;
		};

		const execution = await waitForWorkflowCompletion(executionId);
		expect(execution?.status).toBe(WorkflowExecutionStatus.COMPLETED);

		const logs = await waitForWorkflowLogs(
			ctx.testConfig.deploymentId,
			executionId,
			(entries) => {
				const workerDebugLog = entries.find(
					(entry) =>
						entry.message.message === "PLOY_WORKFLOW_DEBUG_TEST" &&
						entry.metadata?.source === "worker" &&
						entry.message.payload &&
						typeof entry.message.payload === "object" &&
						"orderId" in (entry.message.payload as Record<string, unknown>) &&
						(entry.message.payload as Record<string, unknown>).orderId ===
							orderId,
				);
				const wrapperDebugLog = entries.find(
					(entry) =>
						entry.message.message === "injectBindings ready" &&
						entry.metadata?.source !== "worker",
				);
				return !!workerDebugLog && !!wrapperDebugLog;
			},
		);

		const workerDebugLog = logs.find(
			(entry) =>
				entry.message.message === "PLOY_WORKFLOW_DEBUG_TEST" &&
				entry.metadata?.source === "worker",
		);
		const wrapperDebugLog = logs.find(
			(entry) => entry.message.message === "injectBindings ready",
		);

		expect(workerDebugLog).toMatchObject({
			message: {
				message: "PLOY_WORKFLOW_DEBUG_TEST",
				payload: {
					orderId,
					workflow: "order_processing",
				},
			},
			metadata: {
				source: "worker",
				workflow: {
					workflowExecutionId: executionId,
				},
			},
		});
		expect(wrapperDebugLog).toMatchObject({
			message: {
				message: "injectBindings ready",
				payload: {
					shouldInjectBindings: true,
				},
			},
			metadata: {
				workflow: {
					workflowExecutionId: executionId,
				},
			},
		});
		expect(wrapperDebugLog?.metadata?.source).toBeUndefined();
	}, 60000);

	test("failing workflow exhausts retries and stores final failure details", async () => {
		const triggerResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/trigger-failing?orderId=fail-demo-42&customerId=cust_vip&amount=149.5&priority=overnight`,
		);
		expect(triggerResponse.status).toBe(200);
		const { executionId, input } = (await triggerResponse.json()) as {
			executionId: string;
			input: {
				orderId: string;
				customerId: string;
				amount: number;
				priority: string;
			};
		};

		const execution = await waitForWorkflowCompletion(executionId);
		expect(execution).not.toBeNull();
		expect(execution?.status).toBe(WorkflowExecutionStatus.FAILED);
		expect(execution?.errorMessage).toContain(
			"Card processor rejected charge for fail-demo-42: gateway permanently unavailable",
		);
		expect(execution?.output).toBeNull();

		const steps = await db.query.workflowStepExecution.findMany({
			where: { workflowExecutionId: executionId },
			orderBy: (t, { asc }) => asc(t.stepIndex),
		});
		expect(steps).toHaveLength(2);

		const validateStep = steps.find((s) => s.stepName === "validate_order");
		expect(validateStep).toBeDefined();
		expect(validateStep?.status).toBe("completed");
		expect(extractStoredStepInput(validateStep?.output)).toEqual({
			order: input,
			checks: ["orderId", "customerId", "amount", "priority"],
		});

		const paymentStep = steps.find((s) => s.stepName === "charge_payment");
		expect(paymentStep).toBeDefined();
		expect(paymentStep?.status).toBe("failed");
		expect(paymentStep?.attempt).toBe(4);
		expect(paymentStep?.maxRetries).toBe(3);
		expect(paymentStep?.errorMessage).toContain(
			"Card processor rejected charge for fail-demo-42: gateway permanently unavailable",
		);
		expect(extractStoredStepInput(paymentStep?.output)).toEqual({
			orderId: "fail-demo-42",
			customerId: "cust_vip",
			totalCents: 14950,
			priority: "overnight",
			scenario: "always-fail-after-retries",
		});
		const retryAttempts = extractStoredRetryAttempts(paymentStep?.output);
		expect(retryAttempts).toHaveLength(3);
		expect(retryAttempts.map((retry) => retry.attempt)).toEqual([1, 2, 3]);
		for (const retry of retryAttempts) {
			expect(retry.errorMessage).toContain(
				"Card processor rejected charge for fail-demo-42: gateway permanently unavailable",
			);
			expect(retry.durationMs).toEqual(expect.any(Number));
		}
	}, 60000);
});
