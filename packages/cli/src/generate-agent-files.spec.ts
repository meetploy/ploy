import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findPloyRoot } from "@meetploy/tools/cli";

import {
	AGENT_RULES_END_MARKER,
	AGENT_RULES_START_MARKER,
	ensureAgentRulesForDev,
	ensureAgentRulesForProjects,
	getChangedAgentFiles,
	hasCurrentAgentRules,
	writeAgentFiles,
} from "./generate-agent-files.js";

const mocks = vi.hoisted(() => ({
	determineAgent: vi.fn(),
}));

vi.mock("@vercel/detect-agent", () => ({
	determineAgent: mocks.determineAgent,
}));

describe("agent rule files", () => {
	const tempDirs: string[] = [];

	async function createTempDir(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "ploy-agent-rules-"));
		tempDirs.push(dir);
		return dir;
	}

	beforeEach(() => {
		mocks.determineAgent.mockReset();
	});

	afterEach(async () => {
		await Promise.all(
			tempDirs.splice(0).map((dir) => rm(dir, { recursive: true })),
		);
	});

	it("creates AGENTS.md and a CLAUDE.md import", async () => {
		const dir = await createTempDir();

		const result = writeAgentFiles(dir);

		expect(result).toEqual({ agentsMd: "created", claudeMd: "created" });
		expect(await readFile(join(dir, "AGENTS.md"), "utf-8")).toContain(
			AGENT_RULES_START_MARKER,
		);
		expect(await readFile(join(dir, "CLAUDE.md"), "utf-8")).toBe(
			"@AGENTS.md\n",
		);
	});

	it("prefers AGENTS.md and preserves its existing content", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "AGENTS.md"), "# Existing rules\n", "utf-8");
		await writeFile(join(dir, "CLAUDE.md"), "# Claude rules\n", "utf-8");

		const result = writeAgentFiles(dir);

		expect(result).toEqual({ agentsMd: "updated", claudeMd: "skipped" });
		const agents = await readFile(join(dir, "AGENTS.md"), "utf-8");
		expect(agents).toContain("# Existing rules");
		expect(agents).toContain(AGENT_RULES_START_MARKER);
		expect(await readFile(join(dir, "CLAUDE.md"), "utf-8")).toBe(
			"# Claude rules\n",
		);
	});

	it("updates CLAUDE.md when AGENTS.md does not exist", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "CLAUDE.md"), "# Claude rules\n", "utf-8");

		const result = writeAgentFiles(dir);

		expect(result).toEqual({ agentsMd: "skipped", claudeMd: "updated" });
		expect(await readFile(join(dir, "CLAUDE.md"), "utf-8")).toContain(
			AGENT_RULES_START_MARKER,
		);
	});

	it("replaces a stale block without changing surrounding content", async () => {
		const dir = await createTempDir();
		await writeFile(
			join(dir, "AGENTS.md"),
			`before\n\n${AGENT_RULES_START_MARKER}\nold rules\n${AGENT_RULES_END_MARKER}\n\nafter\n`,
			"utf-8",
		);

		expect(writeAgentFiles(dir).agentsMd).toBe("updated");
		const content = await readFile(join(dir, "AGENTS.md"), "utf-8");
		expect(content).toMatch(/^before\n\n/);
		expect(content).toMatch(/\n\nafter\n$/);
		expect(content).not.toContain("old rules");
		expect(content).toContain("node_modules/@meetploy/cli/dist/docs/");
	});

	it("preserves CRLF line endings", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "AGENTS.md"), "# Existing\r\n", "utf-8");

		writeAgentFiles(dir);

		const content = await readFile(join(dir, "AGENTS.md"), "utf-8");
		expect(content).toContain("\r\n");
		expect(content.replace(/\r\n/g, "")).not.toContain("\n");
	});

	it("does not write when the current block is installed", async () => {
		const dir = await createTempDir();
		writeAgentFiles(dir);

		expect(hasCurrentAgentRules(dir)).toBe(true);
		expect(
			await ensureAgentRulesForDev(dir, { agentDetected: true }),
		).toBeNull();
	});

	it("writes at the resolved standalone project root", async () => {
		const projectDir = await createTempDir();
		const nestedDir = join(projectDir, "src", "nested");
		await mkdir(nestedDir, { recursive: true });
		await writeFile(join(projectDir, "ploy.yaml"), "kind: worker\n", "utf-8");

		const ploy = findPloyRoot(nestedDir);
		expect(ploy).toEqual({ kind: "project", root: projectDir });
		if (ploy.kind !== "project") {
			throw new Error("Expected a standalone Ploy project");
		}

		writeAgentFiles(ploy.root);

		await expect(
			readFile(join(projectDir, "AGENTS.md"), "utf-8"),
		).resolves.toContain(AGENT_RULES_START_MARKER);
		await expect(
			readFile(join(nestedDir, "AGENTS.md"), "utf-8"),
		).rejects.toThrow();
	});

	it("gates writes on agent detection and the config opt-out", async () => {
		const undetectedDir = await createTempDir();
		mocks.determineAgent.mockResolvedValueOnce({
			isAgent: false,
			agent: undefined,
		});
		expect(await ensureAgentRulesForDev(undetectedDir)).toBeNull();

		const disabledDir = await createTempDir();
		expect(
			await ensureAgentRulesForDev(disabledDir, {
				enabled: false,
				agentDetected: true,
			}),
		).toBeNull();
	});

	it("handles selected workspace projects with one detection", async () => {
		const enabledDir = await createTempDir();
		const disabledDir = await createTempDir();
		mocks.determineAgent.mockResolvedValueOnce({
			isAgent: true,
			agent: { name: "codex" },
		});

		const results = await ensureAgentRulesForProjects([
			{ projectDir: enabledDir },
			{ projectDir: disabledDir, enabled: false },
		]);

		expect(mocks.determineAgent).toHaveBeenCalledOnce();
		expect(results[0]).toEqual({
			agentsMd: "created",
			claudeMd: "created",
		});
		expect(results[1]).toBeNull();
		expect(getChangedAgentFiles(results[0]!)).toEqual([
			"AGENTS.md",
			"CLAUDE.md",
		]);
		expect(await readFile(join(enabledDir, "AGENTS.md"), "utf-8")).toContain(
			"searching this project and its ancestor directories",
		);
		await expect(readFile(join(disabledDir, "AGENTS.md"))).rejects.toThrow();
	});
});
