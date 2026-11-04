import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";

import { runMigrations } from "./migrate.js";

const { end, migrate, drizzle } = vi.hoisted(() => {
	const end = vi.fn();
	return {
		end,
		migrate: vi.fn(),
		drizzle: vi.fn(() => ({ $client: { end } })),
	};
});

vi.mock("drizzle-orm/node-postgres", () => ({ drizzle }));
vi.mock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), error: vi.fn() },
}));

describe("runMigrations", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		end.mockResolvedValue(undefined);
		migrate.mockResolvedValue(undefined);
	});

	it("names and closes the migration pool after success", async () => {
		await runMigrations();
		expect(drizzle).toHaveBeenCalledWith({
			connection: {
				connectionString: expect.any(String),
				application_name: "ploy-migrations",
			},
		});
		expect(end).toHaveBeenCalledOnce();
	});

	it("closes the pool and preserves migration failures", async () => {
		const error = new Error("migration failed");
		migrate.mockRejectedValueOnce(error);
		await expect(runMigrations()).rejects.toBe(error);
		expect(end).toHaveBeenCalledOnce();
	});

	it("waits for the migration before closing the pool", async () => {
		let finish!: () => void;
		migrate.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		const running = runMigrations();
		expect(end).not.toHaveBeenCalled();
		finish();
		await running;
		expect(end).toHaveBeenCalledOnce();
	});
});

beforeEach(() => {
	vi.stubEnv(
		"DATABASE_URL",
		"postgres://fixture:fixture@127.0.0.1:15433/fixture",
	);
});
afterEach(() => vi.unstubAllEnvs());

describe("migration target safety", () => {
	it.each([undefined, "", " ", "\n"])(
		"rejects a missing explicit database target before constructing a pool (%j)",
		async (value) => {
			vi.clearAllMocks();
			vi.stubEnv("DATABASE_URL", value);
			await expect(runMigrations()).rejects.toThrow(
				"DATABASE_URL must be explicitly set before running migrations",
			);
			expect(drizzle).not.toHaveBeenCalled();
			expect(migrate).not.toHaveBeenCalled();
			expect(end).not.toHaveBeenCalled();
		},
	);
});
