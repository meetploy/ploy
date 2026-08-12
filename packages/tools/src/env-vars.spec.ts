import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { parseDotEnv, loadDotEnvSync } from "./ploy-config.js";

describe("parseDotEnv", () => {
	test("should parse simple KEY=value pairs", () => {
		const result = parseDotEnv("FOO=bar\nBAZ=qux");
		expect(result).toEqual({ FOO: "bar", BAZ: "qux" });
	});

	test("should ignore comments and empty lines", () => {
		const result = parseDotEnv(
			"# this is a comment\n\nFOO=bar\n# another comment\nBAZ=qux\n",
		);
		expect(result).toEqual({ FOO: "bar", BAZ: "qux" });
	});

	test("should strip surrounding double quotes", () => {
		const result = parseDotEnv('FOO="bar baz"');
		expect(result).toEqual({ FOO: "bar baz" });
	});

	test("should strip surrounding single quotes", () => {
		const result = parseDotEnv("FOO='bar baz'");
		expect(result).toEqual({ FOO: "bar baz" });
	});

	test("should handle values with equals signs", () => {
		const result = parseDotEnv("FOO=bar=baz");
		expect(result).toEqual({ FOO: "bar=baz" });
	});

	test("should handle empty values", () => {
		const result = parseDotEnv("FOO=");
		expect(result).toEqual({ FOO: "" });
	});

	test("should skip lines without equals", () => {
		const result = parseDotEnv("INVALID\nFOO=bar");
		expect(result).toEqual({ FOO: "bar" });
	});

	test("should trim whitespace around keys and values", () => {
		const result = parseDotEnv("  FOO  =  bar  ");
		expect(result).toEqual({ FOO: "bar" });
	});
});

describe("loadDotEnvSync", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `env-test-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("should load .env file from directory", async () => {
		await writeFile(join(testDir, ".env"), "FOO=bar\nBAZ=qux\n");
		const result = loadDotEnvSync(testDir);
		expect(result).toEqual({ FOO: "bar", BAZ: "qux" });
	});

	test("should return empty object if .env does not exist", () => {
		const result = loadDotEnvSync(testDir);
		expect(result).toEqual({});
	});
});

describe("env vars integration with .env file", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `env-integration-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("should expose every .env entry without any declaration", async () => {
		await writeFile(
			join(testDir, ".env"),
			"SECRET_KEY=my-secret-123\nAPI_URL=https://api.example.com\nEXTRA_VAR=also-here\n",
		);

		expect(loadDotEnvSync(testDir)).toEqual({
			SECRET_KEY: "my-secret-123",
			API_URL: "https://api.example.com",
			EXTRA_VAR: "also-here",
		});
	});
});
