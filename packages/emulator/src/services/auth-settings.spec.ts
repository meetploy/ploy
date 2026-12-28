import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { startMockServer } from "@/services/mock-server.js";
import { openDatabase } from "@/utils/sqlite-db.js";
import { initializeDatabases } from "@/utils/sqlite.js";

import type { PloyConfig } from "@/config/ploy-config.js";

type AuthConfig = Omit<NonNullable<PloyConfig["auth"]>, "binding">;

const account = { email: "a@example.com", password: "correct horse battery" };
const CLOSED = { allow_signups: false, require_email_verification: false };

let projectDir: string;
const stops: (() => Promise<void>)[] = [];

beforeEach(async () => {
	projectDir = await mkdtemp(join(tmpdir(), "ploy-auth-settings-"));
});

afterEach(async () => {
	await Promise.all(stops.splice(0).map(async (stop) => await stop()));
	await rm(projectDir, { recursive: true, force: true });
});

/** One run of `ploy dev` with these values in ploy.yaml. */
async function run(auth: AuthConfig, workspace = false) {
	const databases = initializeDatabases(projectDir);
	const config: PloyConfig = { auth: { binding: "AUTH_DB", ...auth } };
	const server = await startMockServer(databases, workspace ? {} : config, {
		port: 0,
		workspace: workspace
			? [
					{ name: "worker", dir: projectDir, config: {} },
					{ name: "site", dir: projectDir, config },
				]
			: undefined,
	});
	const url = `http://localhost:${String(server.port)}`;
	const stop = async () => {
		await server.close();
		databases.close();
	};
	stops.push(stop);
	return {
		stop: async () => {
			stops.splice(stops.indexOf(stop), 1);
			await stop();
		},
		settings: async () => {
			const response = await fetch(`${url}/auth/config`);
			const { allowSignups, emailVerificationRequired } =
				(await response.json()) as Record<string, unknown>;
			return { allowSignups, emailVerificationRequired };
		},
		save: async (settings: object) => {
			const response = await fetch(`${url}/api/auth/settings`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(settings),
			});
			expect(response.status).toBe(200);
		},
		post: async (path: string) =>
			await fetch(`${url}/auth/${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(account),
			}),
	};
}

/** `.ploy/emulator.db` as an earlier release left it, before any seeding. */
function writeEarlierDatabase(change = ""): void {
	initializeDatabases(projectDir).close();
	const db = openDatabase(join(projectDir, ".ploy/emulator.db"));
	db.exec(`
		DROP TABLE auth_settings;
		CREATE TABLE auth_settings (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			session_token_expiry INTEGER NOT NULL DEFAULT 604800,
			allow_signups INTEGER NOT NULL DEFAULT 1,
			require_email_verification INTEGER NOT NULL DEFAULT 1,
			require_name INTEGER NOT NULL DEFAULT 0,
			updated_at INTEGER DEFAULT (strftime('%s', 'now'))
		);
		INSERT INTO auth_settings (id) VALUES (1);
		${change}
	`);
	db.close();
}

describe("the auth settings in ploy.yaml", () => {
	test("seed a new local database", async () => {
		const dev = await run(CLOSED);
		expect(await dev.settings()).toEqual({
			allowSignups: false,
			emailVerificationRequired: false,
		});
		expect((await dev.post("signup")).status).toBe(403);
	});

	test("seed it from the project with auth in a workspace", async () => {
		const dev = await run(CLOSED, true);
		expect((await dev.settings()).allowSignups).toBe(false);
	});

	test("keep the local defaults for what they leave out", async () => {
		const dev = await run({});
		expect(await dev.settings()).toEqual({
			allowSignups: true,
			emailVerificationRequired: true,
		});
	});

	test("count once, then the local dashboard decides", async () => {
		const first = await run(CLOSED);
		await first.save({ allowSignups: true });
		expect((await first.settings()).allowSignups).toBe(true);
		await first.stop();

		const second = await run(CLOSED);
		expect(await second.settings()).toEqual({
			allowSignups: true,
			emailVerificationRequired: false,
		});
		// Back to the defaults by hand is a decision too.
		await second.save({ allowSignups: true, requireEmailVerification: true });
		await second.stop();

		const third = await run(CLOSED);
		expect(await third.settings()).toEqual({
			allowSignups: true,
			emailVerificationRequired: true,
		});
	});

	test("do not count when they change after the first run", async () => {
		await (await run({})).stop();
		const dev = await run(CLOSED);
		expect((await dev.settings()).allowSignups).toBe(true);
	});

	test("reach an existing database nobody changed, and keep its accounts", async () => {
		const earlier = await run({ require_email_verification: false });
		// An earlier release ignored ploy.yaml, so set what it would have had.
		await earlier.save({ allowSignups: true, requireEmailVerification: false });
		expect((await earlier.post("signup")).status).toBe(200);
		await earlier.stop();
		writeEarlierDatabase();

		const dev = await run(CLOSED);
		expect(await dev.settings()).toEqual({
			allowSignups: false,
			emailVerificationRequired: false,
		});
		expect((await dev.post("signin")).status).toBe(200);
	});

	test("leave an existing database alone that someone changed", async () => {
		writeEarlierDatabase("UPDATE auth_settings SET require_name = 1;");
		const dev = await run(CLOSED);
		expect(await dev.settings()).toEqual({
			allowSignups: true,
			emailVerificationRequired: true,
		});
	});
});
