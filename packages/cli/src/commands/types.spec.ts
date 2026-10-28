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
				SANDBOX: "default",
			},
		});

		expect(output).toContain("\t\tSANDBOX: SandboxBinding;");
	});

	it("includes service bindings when configured", () => {
		const output = generateEnvType({
			service: {
				API: "api",
			},
		});

		expect(output).toContain("\t\tAPI: ServiceBinding;");
	});

	it("includes cache bindings when configured", () => {
		const output = generateEnvType({
			cache: {
				CACHE: "default",
			},
		});

		expect(output).toContain("\t\tCACHE: CacheBinding;");
	});

	it("includes the email binding when configured", () => {
		const output = generateEnvType({ email: { binding: "EMAIL" } });

		expect(output).toContain("\t\tEMAIL: EmailBinding;");
		expect(generateEnvType({ email: {} })).not.toContain("EmailBinding");
	});

	it("always types vars as an untyped record", () => {
		const output = generateEnvType({});

		expect(output).toContain("\t\tvars: Record<string, string>;");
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
