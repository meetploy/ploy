import { readdirSync, readFileSync } from "node:fs";

import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseError } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_ATTEMPTS, runMigrations } from "./migrate.js";

import type * as Pg from "pg";

const { client, Client, migrate, drizzle, sleep } = vi.hoisted(() => {
	const client = {
		on: vi.fn(),
		connect: vi.fn(),
		query: vi.fn(),
		end: vi.fn(),
	};
	return {
		client,
		Client: vi.fn(function () {
			return client;
		}),
		migrate: vi.fn(),
		drizzle: vi.fn((config: unknown) => config),
		sleep: vi.fn(),
	};
});

vi.mock("pg", async (importOriginal) => ({
	...(await importOriginal<typeof Pg>()),
	Client,
}));
vi.mock("node:timers/promises", () => ({ setTimeout: sleep }));
vi.mock("drizzle-orm/node-postgres", () => ({ drizzle }));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const DATABASE_URL =
	"postgres://fixture:fixture@127.0.0.1:15433/fixture?sslmode=verify-full";

function serverError(code: string): DatabaseError {
	const error = new DatabaseError("server error", 0, "error");
	error.code = code;
	return error;
}

beforeEach(() => {
	vi.resetAllMocks();
	Client.mockImplementation(function () {
		return client;
	});
	drizzle.mockImplementation((config) => config);
	vi.stubEnv("DATABASE_URL", DATABASE_URL);
});
afterEach(() => vi.unstubAllEnvs());

describe("runMigrations", () => {
	it("limits lock waits on its own connection before migrating", async () => {
		await runMigrations();
		expect(Client).toHaveBeenCalledExactlyOnceWith({
			connectionString: DATABASE_URL,
			application_name: "ploy-migrations",
		});
		expect(client.query.mock.calls).toEqual([
			["SET lock_timeout = 2000"],
			["SELECT pg_advisory_lock(hashtextextended('ploy-migrations', 0))"],
		]);
		expect(migrate).toHaveBeenCalledExactlyOnceWith(
			{ client },
			{ migrationsFolder: "./migrations" },
		);
		expect(migrate.mock.invocationCallOrder[0]).toBeGreaterThan(
			client.query.mock.invocationCallOrder[1],
		);
		expect(client.end).toHaveBeenCalledOnce();
	});

	it("does not migrate when the limit cannot be set", async () => {
		const error = serverError("42501");
		client.query.mockRejectedValueOnce(error);
		await expect(runMigrations()).rejects.toBe(error);
		expect(migrate).not.toHaveBeenCalled();
		expect(client.end).toHaveBeenCalledOnce();
	});

	it("waits for the migration before closing the connection", async () => {
		let finish!: () => void;
		migrate.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		const running = runMigrations();
		await vi.waitFor(() => expect(migrate).toHaveBeenCalledOnce());
		expect(client.end).not.toHaveBeenCalled();
		finish();
		await running;
		expect(client.end).toHaveBeenCalledOnce();
	});

	it("retries a lock timeout on a new connection, a limited number of times", async () => {
		const error = new DrizzleQueryError("ALTER", [], serverError("55P03"));
		migrate.mockRejectedValue(error);
		await expect(runMigrations()).rejects.toBe(error);
		expect(Client).toHaveBeenCalledTimes(MAX_ATTEMPTS);
		expect(client.end).toHaveBeenCalledTimes(MAX_ATTEMPTS);
		expect(sleep).toHaveBeenCalledTimes(MAX_ATTEMPTS - 1);
	});

	it.each([
		["a statement timeout", serverError("57014")],
		["a deadlock", serverError("40P01")],
		["a terminated session", serverError("57P01")],
		["a duplicate column", serverError("42701")],
		["a lost connection", new Error("Connection terminated unexpectedly")],
		[
			"an error that only looks like a lock timeout",
			Object.assign(new Error("not from the server"), { code: "55P03" }),
		],
	])("does not retry %s", async (_, cause) => {
		const error = new DrizzleQueryError("ALTER", [], cause);
		migrate.mockRejectedValue(error);
		await expect(runMigrations()).rejects.toBe(error);
		expect(Client).toHaveBeenCalledOnce();
		expect(client.end).toHaveBeenCalledOnce();
		expect(sleep).not.toHaveBeenCalled();
	});
});

describe("migration target safety", () => {
	it.each([undefined, "", " ", "\n"])(
		"rejects a missing explicit database target before connecting (%j)",
		async (value) => {
			vi.stubEnv("DATABASE_URL", value);
			await expect(runMigrations()).rejects.toThrow(
				"DATABASE_URL must be explicitly set before running migrations",
			);
			expect(Client).not.toHaveBeenCalled();
			expect(migrate).not.toHaveBeenCalled();
		},
	);
});

describe("migration files", () => {
	it("stay in the one transaction and keep the lock limit", () => {
		const folder = new URL("../migrations/", import.meta.url);
		const offending = readdirSync(folder).filter((name) => {
			const sql = readFileSync(new URL(`${name}/migration.sql`, folder), "utf8")
				.replaceAll(/--.*$/gm, "")
				.replaceAll(/\$(\w*)\$[\s\S]*?\$\1\$/g, "");
			return (
				/lock_timeout/i.test(sql) ||
				/(?:^|;)\s*(?:begin|start|commit|end|rollback|abort|prepare)\b/i.test(
					sql,
				)
			);
		});
		// Merged before the limit existed; sets 10 seconds.
		expect(offending).toEqual(["20260810211925_empty_dreaming_celestial"]);
	});
});
