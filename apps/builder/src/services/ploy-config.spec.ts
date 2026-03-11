import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	normalizePloyConfig,
	readPloyConfigFromDirectory,
} from "./ploy-config.js";

describe("readPloyConfigFromDirectory", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `builder-ploy-config-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("resolves agentSDK bindings for builder deployments", async () => {
		await writeFile(
			join(testDir, "ploy.yaml"),
			`kind: worker
agentSDK: true
main: src/index.ts
`,
			"utf-8",
		);

		const config = await readPloyConfigFromDirectory(testDir);

		expect(config?.ai).toBe(true);
		expect(config?.state?.PLOY_AGENT_STATE).toBe("ploy_agent_state");
		expect(config?.fs?.PLOY_AGENT_FILES).toBe("ploy_agent_files");
		expect(config?.workflow?.PLOY_AGENT_WORKFLOW).toBe("ploy_agent_run");
		expect(config?.timer?.PLOY_AGENT_SCHEDULER).toBe("ploy_agent_scheduler");
	});

	test("rejects user-defined reserved PLOY bindings", async () => {
		await writeFile(
			join(testDir, "ploy.yaml"),
			`kind: worker
agentSDK: true
main: src/index.ts
workflow:
  PLOY_AGENT_WORKFLOW: agent_run
`,
			"utf-8",
		);

		await expect(readPloyConfigFromDirectory(testDir)).rejects.toThrow(
			"Bindings starting with 'PLOY_' are managed by Ploy",
		);
	});
});

describe("normalizePloyConfig", () => {
	test("expands raw agentSDK config objects used later in deployment processing", () => {
		const config = normalizePloyConfig({
			kind: "worker",
			agentSDK: true,
			env: {
				TELEGRAM_BOT_TOKEN: "$TELEGRAM_BOT_TOKEN",
			},
		});

		expect(config?.workflow?.PLOY_AGENT_WORKFLOW).toBe("ploy_agent_run");
		expect(config?.state?.PLOY_AGENT_STATE).toBe("ploy_agent_state");
		expect(config?.fs?.PLOY_AGENT_FILES).toBe("ploy_agent_files");
		expect(config?.timer?.PLOY_AGENT_SCHEDULER).toBe("ploy_agent_scheduler");
	});
});
