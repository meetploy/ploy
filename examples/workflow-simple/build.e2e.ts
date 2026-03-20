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
});
