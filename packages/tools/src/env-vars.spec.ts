import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	parseDotEnv,
	loadDotEnvSync,
	resolveDeclaredEnvVars,
	resolveEnvVars,
	resolveProjectEnvVars,
} from "./ploy-config.js";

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

	// `.env` is the documented file. `.env.local` is read only so Next.js
	// projects stay consistent — Next loads it natively, so ignoring it here
	// would leave a variable on process.env but missing from env.vars.
	test("should load .env.local and let it win over .env", async () => {
		await writeFile(join(testDir, ".env"), "FOO=from-env\nSHARED=from-env\n");
		await writeFile(join(testDir, ".env.local"), "FOO=from-local\n");

		const result = loadDotEnvSync(testDir);
		expect(result).toEqual({ FOO: "from-local", SHARED: "from-env" });
	});

	test("should load .env.local without a .env present", async () => {
		await writeFile(join(testDir, ".env.local"), "FOO=from-local\n");

		const result = loadDotEnvSync(testDir);
		expect(result).toEqual({ FOO: "from-local" });
	});
});

describe("resolveProjectEnvVars", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `env-project-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("resolves hardcoded values and dotenv-backed references", async () => {
		await writeFile(join(testDir, ".env"), "SECRET_KEY=dev-secret\n");

		const result = resolveProjectEnvVars(testDir, {
			env: { APP_NAME: "my-app", SECRET_KEY: "$SECRET_KEY" },
		});

		expect(result).toEqual({ APP_NAME: "my-app", SECRET_KEY: "dev-secret" });
	});

	test("resolves a reference whose name differs from the key", async () => {
		await writeFile(join(testDir, ".env"), "DATABASE_URL=postgres://local\n");

		const result = resolveProjectEnvVars(testDir, {
			env: { DB_URL: "$DATABASE_URL" },
		});

		// The source name stays available alongside the renamed key.
		expect(result).toEqual({
			DB_URL: "postgres://local",
			DATABASE_URL: "postgres://local",
		});
	});

	test("omits references that resolve nowhere", () => {
		const result = resolveProjectEnvVars(testDir, {
			env: { MISSING: "$DEFINITELY_NOT_SET_ANYWHERE_12345" },
		});

		expect(result).toEqual({});
	});

	test("passes through dotenv variables that ploy.yaml never declares", async () => {
		await writeFile(
			join(testDir, ".env"),
			"UNDECLARED=from-env\nOTHER=also-here\n",
		);

		const result = resolveProjectEnvVars(testDir, { env: { APP_NAME: "x" } });

		expect(result).toEqual({
			APP_NAME: "x",
			UNDECLARED: "from-env",
			OTHER: "also-here",
		});
	});

	test("passes through dotenv variables with no env section at all", async () => {
		await writeFile(join(testDir, ".env"), "UNDECLARED=from-env\n");

		expect(resolveProjectEnvVars(testDir, {})).toEqual({
			UNDECLARED: "from-env",
		});
	});

	test("lets a dotenv value override a hardcoded declaration", async () => {
		await writeFile(join(testDir, ".env"), "APP_NAME=dotenv-override\n");

		const result = resolveProjectEnvVars(testDir, {
			env: { APP_NAME: "from-yaml" },
		});

		expect(result).toEqual({ APP_NAME: "dotenv-override" });
	});

	test("returns an empty record with no env section and no dotenv files", () => {
		expect(resolveProjectEnvVars(testDir, {})).toEqual({});
	});
});

describe("resolveDeclaredEnvVars", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `env-declared-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("returns only declared keys, leaving the rest to the caller", async () => {
		await writeFile(
			join(testDir, ".env"),
			"DATABASE_URL=postgres://local\nUNDECLARED=ignored-here\n",
		);

		const result = resolveDeclaredEnvVars(testDir, {
			env: { APP_NAME: "my-app", DB_URL: "$DATABASE_URL" },
		});

		expect(result).toEqual({
			APP_NAME: "my-app",
			DB_URL: "postgres://local",
		});
	});

	test("lets a dotenv value override a hardcoded declaration", async () => {
		await writeFile(join(testDir, ".env"), "APP_NAME=dotenv-override\n");

		const result = resolveDeclaredEnvVars(testDir, {
			env: { APP_NAME: "from-yaml" },
		});

		expect(result).toEqual({ APP_NAME: "dotenv-override" });
	});

	test("returns an empty record when nothing is declared", async () => {
		await writeFile(join(testDir, ".env"), "UNDECLARED=from-env\n");

		expect(resolveDeclaredEnvVars(testDir, {})).toEqual({});
	});
});

describe("resolveEnvVars", () => {
	test("should resolve $VAR references from dotEnv", () => {
		const configEnv = { FOO: "$FOO", BAR: "$BAR" };
		const dotEnv = { FOO: "from-dotenv", BAR: "also-dotenv" };
		const processEnv = {};

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({ FOO: "from-dotenv", BAR: "also-dotenv" });
	});

	test("should resolve $VAR references from processEnv when not in dotEnv", () => {
		const configEnv = { FOO: "$FOO" };
		const dotEnv = {};
		const processEnv = { FOO: "from-process" };

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({ FOO: "from-process" });
	});

	test("should prefer dotEnv over processEnv", () => {
		const configEnv = { FOO: "$FOO" };
		const dotEnv = { FOO: "from-dotenv" };
		const processEnv = { FOO: "from-process" };

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({ FOO: "from-dotenv" });
	});

	test("should use hardcoded values as-is", () => {
		const configEnv = { FOO: "hardcoded-value", BAR: "another-value" };
		const dotEnv = {};
		const processEnv = {};

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({ FOO: "hardcoded-value", BAR: "another-value" });
	});

	test("should handle mix of $refs and hardcoded values", () => {
		const configEnv = {
			FOO: "$FOO",
			BAR: "hardcoded",
			BAZ: "$BAZ",
		};
		const dotEnv = { FOO: "from-dotenv" };
		const processEnv = { BAZ: "from-process" };

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({
			FOO: "from-dotenv",
			BAR: "hardcoded",
			BAZ: "from-process",
		});
	});

	test("should omit unresolved $VAR references", () => {
		const configEnv = { FOO: "$FOO", BAR: "$MISSING" };
		const dotEnv = { FOO: "exists" };
		const processEnv = {};

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({ FOO: "exists" });
		expect(result).not.toHaveProperty("BAR");
	});

	test("should handle empty config env", () => {
		const result = resolveEnvVars({}, {}, {});
		expect(result).toEqual({});
	});

	test("should resolve $VAR where var name differs from key", () => {
		const configEnv = { MY_KEY: "$SOME_OTHER_VAR" };
		const dotEnv = { SOME_OTHER_VAR: "the-value" };
		const processEnv = {};

		const result = resolveEnvVars(configEnv, dotEnv, processEnv);
		expect(result).toEqual({ MY_KEY: "the-value" });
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

	test("should load .env and resolve $refs from ploy.yaml env section", async () => {
		await writeFile(
			join(testDir, ".env"),
			"SECRET_KEY=my-secret-123\nAPI_URL=https://api.example.com\n",
		);

		const configEnv = {
			SECRET_KEY: "$SECRET_KEY",
			API_URL: "$API_URL",
			APP_NAME: "my-app",
		};

		const dotEnv = loadDotEnvSync(testDir);
		const result = resolveEnvVars(configEnv, dotEnv, {});

		expect(result).toEqual({
			SECRET_KEY: "my-secret-123",
			API_URL: "https://api.example.com",
			APP_NAME: "my-app",
		});
	});

	// This is the primitive that resolves the `env` section alone, so its output
	// is limited to declared keys. Undeclared variables still reach the worker —
	// resolveProjectEnvVars adds them on top; see its tests above.
	test("should return only the keys the config declares", async () => {
		await writeFile(
			join(testDir, ".env"),
			"SECRET_KEY=my-secret\nEXTRA_VAR=added-by-resolveProjectEnvVars\n",
		);

		const configEnv = {
			SECRET_KEY: "$SECRET_KEY",
		};

		const dotEnv = loadDotEnvSync(testDir);
		const result = resolveEnvVars(configEnv, dotEnv, {});

		expect(result).toEqual({ SECRET_KEY: "my-secret" });
		expect(result).not.toHaveProperty("EXTRA_VAR");
	});

	test("production project can override only $refs, not hardcoded values", async () => {
		// In production, env vars come from the deployment resolver (environmentVariables).
		// Only $refs can be overridden by the production environment.
		// Hardcoded values in ploy.yaml are always used as-is.

		const configEnv = {
			FOO: "$FOO", // can be overridden in production
			BAR: "hardcoded", // cannot be overridden, always "hardcoded"
		};

		// Simulate production env vars (from deployment resolver)
		const productionEnv = { FOO: "production-value", BAR: "ignored" };

		// In production, $refs are resolved from the production env
		const result = resolveEnvVars(configEnv, {}, productionEnv);

		expect(result).toEqual({
			FOO: "production-value",
			BAR: "hardcoded",
		});
	});
});
