import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { detectMonorepo } from "./package-manager.js";

describe("detectMonorepo", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `monorepo-test-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("should detect pnpm workspace", async () => {
		await writeFile(
			join(testDir, "pnpm-workspace.yaml"),
			"packages:\n  - apps/*\n",
		);
		await writeFile(join(testDir, "package.json"), "{}");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("pnpm-workspace");
		expect(result.indicators).toContain("pnpm-workspace.yaml");
	});

	test("should detect yarn workspace", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({ workspaces: ["packages/*"] }),
		);
		await writeFile(join(testDir, "yarn.lock"), "");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("yarn-workspace");
		expect(result.indicators).toContain("package.json workspaces");
	});

	test("should detect npm workspace", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({ workspaces: ["packages/*"] }),
		);

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("npm-workspace");
		expect(result.indicators).toContain("package.json workspaces");
	});

	test("should detect yarn workspace with packages object syntax", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({ workspaces: { packages: ["packages/*"] } }),
		);
		await writeFile(join(testDir, "yarn.lock"), "");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("yarn-workspace");
		expect(result.indicators).toContain("package.json workspaces");
	});

	test("should detect lerna monorepo", async () => {
		await writeFile(join(testDir, "lerna.json"), "{}");
		await writeFile(join(testDir, "package.json"), "{}");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("lerna");
		expect(result.indicators).toContain("lerna.json");
	});

	test("should detect nx monorepo", async () => {
		await writeFile(join(testDir, "nx.json"), "{}");
		await writeFile(join(testDir, "package.json"), "{}");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("nx");
		expect(result.indicators).toContain("nx.json");
	});

	test("should detect turbo monorepo", async () => {
		await writeFile(join(testDir, "turbo.json"), "{}");
		await writeFile(join(testDir, "package.json"), "{}");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("turbo");
		expect(result.indicators).toContain("turbo.json");
	});

	test("should detect rush monorepo", async () => {
		await writeFile(join(testDir, "rush.json"), "{}");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("rush");
		expect(result.indicators).toContain("rush.json");
	});

	test("should detect multiple indicators", async () => {
		await writeFile(
			join(testDir, "pnpm-workspace.yaml"),
			"packages:\n  - apps/*\n",
		);
		await writeFile(join(testDir, "turbo.json"), "{}");
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({ workspaces: ["apps/*"] }),
		);

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("pnpm-workspace"); // First detected takes priority
		expect(result.indicators).toContain("pnpm-workspace.yaml");
		expect(result.indicators).toContain("turbo.json");
		expect(result.indicators).toContain("package.json workspaces");
	});

	test("should not detect monorepo for simple project", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({ name: "my-app", version: "1.0.0" }),
		);

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(false);
		expect(result.type).toBeUndefined();
		expect(result.indicators).toHaveLength(0);
	});

	test("should not detect monorepo for empty directory", async () => {
		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(false);
		expect(result.type).toBeUndefined();
		expect(result.indicators).toHaveLength(0);
	});

	test("should handle invalid JSON in package.json", async () => {
		await writeFile(join(testDir, "package.json"), "not valid json");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(false);
		expect(result.indicators).toHaveLength(0);
	});

	test("should prioritize pnpm-workspace over turbo", async () => {
		await writeFile(
			join(testDir, "pnpm-workspace.yaml"),
			"packages:\n  - apps/*\n",
		);
		await writeFile(join(testDir, "turbo.json"), "{}");
		await writeFile(join(testDir, "package.json"), "{}");

		const result = await detectMonorepo(testDir);

		expect(result.isMonorepo).toBe(true);
		expect(result.type).toBe("pnpm-workspace");
	});
});
