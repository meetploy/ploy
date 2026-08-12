import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveNextDevEnvVars } from "./next-dev.js";

describe("resolveNextDevEnvVars", () => {
	let projectDir: string;

	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), "ploy-next-dev-"));
	});

	afterEach(async () => {
		await rm(projectDir, { recursive: true, force: true });
	});

	async function writeConfig(env: string): Promise<void> {
		await writeFile(
			join(projectDir, "ploy.yaml"),
			["kind: nextjs", "env:", env, ""].join("\n"),
		);
	}

	it("resolves hardcoded values that no dotenv file could provide", async () => {
		await writeConfig("  APP_NAME: my-app");

		expect(resolveNextDevEnvVars(projectDir)).toEqual({ APP_NAME: "my-app" });
	});

	it("resolves a reference whose name differs from the key", async () => {
		await writeConfig("  DB_URL: $DATABASE_URL");
		await writeFile(
			join(projectDir, ".env"),
			"DATABASE_URL=postgres://local\n",
		);

		expect(resolveNextDevEnvVars(projectDir)).toEqual({
			DB_URL: "postgres://local",
		});
	});

	it("prefers .env.local over .env", async () => {
		await writeConfig("  SECRET_KEY: $SECRET_KEY");
		await writeFile(join(projectDir, ".env"), "SECRET_KEY=from-env\n");
		await writeFile(join(projectDir, ".env.local"), "SECRET_KEY=from-local\n");

		expect(resolveNextDevEnvVars(projectDir)).toEqual({
			SECRET_KEY: "from-local",
		});
	});

	it("leaves undeclared dotenv variables to Next's own loader", async () => {
		await writeConfig("  APP_NAME: my-app");
		await writeFile(join(projectDir, ".env"), "UNDECLARED=from-env\n");

		// Injecting this would override Next's precedence, where a shell value
		// beats a .env entry. Next loads the file itself, so it still works.
		expect(resolveNextDevEnvVars(projectDir)).toEqual({ APP_NAME: "my-app" });
	});

	it("lets a dotenv value override a hardcoded declaration", async () => {
		await writeConfig("  APP_NAME: from-yaml");
		await writeFile(
			join(projectDir, ".env.local"),
			"APP_NAME=local-override\n",
		);

		expect(resolveNextDevEnvVars(projectDir)).toEqual({
			APP_NAME: "local-override",
		});
	});

	it("returns an empty record when there is no ploy.yaml", () => {
		expect(resolveNextDevEnvVars(projectDir)).toEqual({});
	});
});
