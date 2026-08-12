import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { afterEach, beforeEach, vi } from "vitest";

import { generateEnvType } from "./types-generator.js";
import { typesCommand } from "./types.js";

describe("generateEnvType", () => {
	it("includes the AI binding alongside the raw AI env vars", () => {
		const output = generateEnvType({
			ai: true,
		});

		expect(output).toContain("\t\tAI: Ai;");
		expect(output).toContain("\t\tPLOY_AI_URL: string;");
		expect(output).toContain("\t\tPLOY_AI_TOKEN: string;");
	});

	it("includes asset bindings when configured", () => {
		const output = generateEnvType({
			assets: {
				binding: "ASSETS",
			},
		});

		expect(output).toContain("\t\tASSETS: AssetBinding;");
	});

	it("includes sandbox bindings when configured", () => {
		const output = generateEnvType({
			sandbox: {
				SANDBOX: "soulforge",
			},
		});

		expect(output).toContain("\t\tSANDBOX: SandboxBinding;");
	});

	it("includes cache bindings when configured", () => {
		const output = generateEnvType({
			cache: {
				CACHE: "default",
			},
		});

		expect(output).toContain("\t\tCACHE: CacheBinding;");
	});

	it("types declared env vars on process.env as well as env.vars", () => {
		const output = generateEnvType({
			env: {
				APP_NAME: "my-app",
				SECRET_KEY: "$SECRET_KEY",
			},
		});

		expect(output).toContain("\t\tvars: {\n\t\t\tAPP_NAME: string;");
		expect(output).toContain("\tnamespace NodeJS {");
		expect(output).toContain("\t\tinterface ProcessEnv {");
		expect(output).toContain("\t\t\tAPP_NAME?: string;");
		expect(output).toContain("\t\t\tSECRET_KEY?: string;");
	});

	it("keeps vars open so undeclared variables still type-check", () => {
		const output = generateEnvType({
			env: {
				APP_NAME: "my-app",
			},
		});

		expect(output).toContain("} & Record<string, string | undefined>;");
	});

	it("still declares vars when no env vars are declared", () => {
		const output = generateEnvType({
			db: {
				DB: "default",
			},
		});

		// A variable can reach the worker from the dashboard alone, so `vars`
		// exists at runtime regardless of what ploy.yaml lists.
		expect(output).toContain("\t\tvars: Record<string, string | undefined>;");
		// Nothing is declared, so there is nothing precise to add to process.env.
		expect(output).not.toContain("ProcessEnv");
	});
});

describe("types command", () => {
	let originalCwd: string;
	let tempDir: string;
	let originalExit: typeof process.exit;
	let originalLog: typeof console.log;

	beforeEach(async () => {
		originalCwd = process.cwd();
		tempDir = await mkdtemp(join(tmpdir(), "ploy-types-"));
		originalExit = process.exit.bind(process);
		originalLog = console.log;

		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never;
		console.log = vi.fn();
	});

	afterEach(async () => {
		process.chdir(originalCwd);
		process.exit = originalExit;
		console.log = originalLog;
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
		}
	});

	it("generates Database and StateBinding env types for state-first bindings", async () => {
		await writeFile(
			join(tempDir, "ploy.yaml"),
			[
				"kind: worker",
				"db:",
				"  DB: default",
				"assets:",
				"  binding: ASSETS",
				"state:",
				"  STATE: default",
				"",
			].join("\n"),
		);
		await writeFile(
			join(tempDir, "tsconfig.json"),
			JSON.stringify({ compilerOptions: {}, include: ["src"] }, null, "\t") +
				"\n",
		);

		process.chdir(tempDir);

		await expect(typesCommand()).rejects.toThrow("process.exit(0)");

		const envTypes = await readFile(join(tempDir, "env.d.ts"), "utf-8");
		expect(envTypes).toContain(
			'/// <reference types="@meetploy/types/globals" />',
		);
		expect(envTypes).toContain("\t\tDB: Database;");
		expect(envTypes).toContain("\t\tASSETS: AssetBinding;");
		expect(envTypes).toContain("\t\tSTATE: StateBinding;");
		expect(envTypes).not.toContain("CacheBinding");

		const tsconfig = JSON.parse(
			await readFile(join(tempDir, "tsconfig.json"), "utf-8"),
		) as {
			include: string[];
		};
		expect(tsconfig.include).toContain("env.d.ts");
	});
});
