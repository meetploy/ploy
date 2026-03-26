import { access, rm } from "fs/promises";
import { join } from "path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import { db } from "../../packages/db/src/index.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("agent-sdk-e2e build", () => {
	const ctx = createE2EContext({
		testSuiteName: "agent-sdk-e2e",
		projectDirname: import.meta.dirname,
	});

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 90000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("resolves agentSDK bindings from ploy.yaml", async () => {
		expect(ctx.testConfig.ai).toBe(true);
		expect(ctx.testConfig.workflowBindings).toEqual([
			{
				bindingName: "PLOY_AGENT_WORKFLOW",
				workflowName: "ploy_agent_run",
				workflowId: `${ctx.testConfig.organizationId}-ploy_agent_run`,
			},
		]);
		expect(ctx.testConfig.stateBindings).toEqual([
			{
				bindingName: "PLOY_AGENT_STATE",
				stateName: "ploy_agent_state",
				stateId: `${ctx.testConfig.organizationId}-ploy_agent_state`,
			},
		]);
		expect(ctx.testConfig.fileStorageBindings).toEqual([
			{
				bindingName: "PLOY_AGENT_FILES",
				fsName: "ploy_agent_files",
				fsId: `${ctx.testConfig.organizationId}-ploy_agent_files`,
			},
		]);
		expect(ctx.testConfig.timerBindings).toEqual([
			{
				bindingName: "PLOY_AGENT_SCHEDULER",
				timerName: "ploy_agent_scheduler",
				timerId: `${ctx.testConfig.organizationId}-ploy_agent_scheduler`,
			},
		]);
	});

	test("creates project bindings for resolved agentSDK resources", async () => {
		const workflowBindings = await db.query.projectWorkflowBinding.findMany({
			where: {
				projectId: { eq: ctx.testConfig.projectId },
			},
		});
		const stateBindings = await db.query.projectStateBinding.findMany({
			where: {
				projectId: { eq: ctx.testConfig.projectId },
			},
		});
		const fileStorageBindings =
			await db.query.projectFileStorageBinding.findMany({
				where: {
					projectId: { eq: ctx.testConfig.projectId },
				},
			});
		const timerBindings = await db.query.projectTimerBinding.findMany({
			where: {
				projectId: { eq: ctx.testConfig.projectId },
			},
		});

		expect(workflowBindings).toHaveLength(1);
		expect(workflowBindings[0]?.bindingName).toBe("PLOY_AGENT_WORKFLOW");
		expect(stateBindings).toHaveLength(1);
		expect(stateBindings[0]?.bindingName).toBe("PLOY_AGENT_STATE");
		expect(fileStorageBindings).toHaveLength(1);
		expect(fileStorageBindings[0]?.bindingName).toBe("PLOY_AGENT_FILES");
		expect(timerBindings).toHaveLength(1);
		expect(timerBindings[0]?.bindingName).toBe("PLOY_AGENT_SCHEDULER");
	});

	test("builds and deploys agent-sdk worker", async () => {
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
		await expect(
			access(join(result.outputDir, "index.js")),
		).resolves.toBeUndefined();

		const uploadResult = await uploadToS3(
			ctx.distDir,
			ctx.testConfig.projectId,
			ctx.testConfig.deploymentId,
			"dynamic",
		);

		expect(uploadResult.success).toBe(true);
		expect(uploadResult.uploadedFiles).toBeGreaterThan(0);
	}, 120000);

	test("handles chat traffic with only agentSDK-defined bindings", async () => {
		const rootResponse = await fetch(ctx.testConfig.deploymentBaseUrl);
		expect(rootResponse.status).toBe(200);
		expect(await rootResponse.text()).toContain("Agent SDK E2E Example");

		const chatResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/chat`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					userId: "build-user-1",
					chatId: "build-chat-1",
					text: "Hello agent!",
				}),
			},
		);

		expect(chatResponse.status).toBe(200);
		const chatData = (await chatResponse.json()) as {
			ok: boolean;
			responses: Array<{ type: string; data: unknown }>;
		};
		expect(chatData.ok).toBe(true);
		expect(chatData.responses.some((r) => r.type === "typing")).toBe(true);

		await new Promise((resolve) => {
			setTimeout(resolve, 1000);
		});

		const workspaceResponse = await fetch(
			`${ctx.testConfig.deploymentBaseUrl}/workspace?userId=build-user-1`,
		);
		expect(workspaceResponse.status).toBe(200);

		const workspaceData = (await workspaceResponse.json()) as {
			workspace: {
				userId: string;
				chatId: string;
				platform: string;
				messages: Array<{ role: string; content: string }>;
			} | null;
		};

		expect(workspaceData.workspace).not.toBeNull();
		expect(workspaceData.workspace?.userId).toBe("build-user-1");
		expect(workspaceData.workspace?.chatId).toBe("build-chat-1");
		expect(workspaceData.workspace?.platform).toBe("http");
		expect(workspaceData.workspace?.messages[0]?.content).toBe("Hello agent!");
	}, 30000);
});
