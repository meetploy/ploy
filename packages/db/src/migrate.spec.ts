import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runMigrations } from "./migrate.js";

const { client, Client, migrate } = vi.hoisted(() => {
	const client = {
		on: vi.fn(),
		connect: vi.fn(),
		query: vi.fn(),
		end: vi.fn(),
	};
	return { client, Client: vi.fn(), migrate: vi.fn() };
});

vi.mock("pg", () => ({ Client }));
vi.mock("drizzle-orm/node-postgres", () => ({
	drizzle: (config: unknown) => config,
}));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), error: vi.fn() },
}));

const DATABASE_URL =
	"postgres://fixture:fixture@127.0.0.1:15433/fixture?sslmode=verify-full";

beforeEach(() => {
	vi.resetAllMocks();
	Client.mockImplementation(function () {
		return client;
	});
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
			["SET lock_timeout = 10000"],
			["SELECT pg_advisory_lock(hashtextextended('ploy-migrations', 0))"],
			["SET lock_timeout = 2000"],
		]);
		expect(migrate).toHaveBeenCalledExactlyOnceWith(
			{ client },
			{ migrationsFolder: "./migrations" },
		);
		expect(migrate.mock.invocationCallOrder[0]).toBeGreaterThan(
			client.query.mock.invocationCallOrder[2],
		);
		expect(client.end).toHaveBeenCalledOnce();
	});

	it.each([0, 1, 2])(
		"does not migrate when preparation step %i fails",
		async (step) => {
			const error = new Error("preparation failed");
			for (let done = 0; done < step; done++) {
				client.query.mockResolvedValueOnce(undefined);
			}
			client.query.mockRejectedValueOnce(error);
			await expect(runMigrations()).rejects.toBe(error);
			expect(migrate).not.toHaveBeenCalled();
			expect(client.end).toHaveBeenCalledOnce();
		},
	);

	it("closes the connection and preserves migration failures", async () => {
		const error = new Error("migration failed");
		migrate.mockRejectedValue(error);
		await expect(runMigrations()).rejects.toBe(error);
		expect(migrate).toHaveBeenCalledOnce();
		expect(Client).toHaveBeenCalledOnce();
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
