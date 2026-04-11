import { beforeEach, describe, expect, it, vi } from "vitest";

const databasePlacementFindFirst = vi.fn();
const storageGroupFindFirst = vi.fn();
const insert = vi.fn();
const ensureLibsqlNamespace = vi.fn();

vi.mock("./db.js", () => ({
	db: {
		query: {
			databasePlacement: {
				findFirst: databasePlacementFindFirst,
			},
			storageGroup: {
				findFirst: storageGroupFindFirst,
			},
		},
		insert,
	},
}));

vi.mock("./libsql-admin.js", () => ({
	ensureLibsqlNamespace,
}));

async function loadStorageModule() {
	vi.resetModules();
	return await import("./storage.js");
}

describe("ensureDatabasePlacement", () => {
	beforeEach(() => {
		databasePlacementFindFirst.mockReset();
		storageGroupFindFirst.mockReset();
		insert.mockReset();
		ensureLibsqlNamespace.mockReset();
	});

	it("reconciles the namespace for existing placements", async () => {
		databasePlacementFindFirst.mockResolvedValue({
			databaseId: "db-existing",
			namespace: "db-existing",
			storageGroup: {
				replicas: [
					{
						role: "primary",
						adminUrl: "http://127.0.0.1:18182",
					},
				],
			},
		});

		const { ensureDatabasePlacement } = await loadStorageModule();

		await ensureDatabasePlacement({ databaseId: "db-existing" });

		expect(ensureLibsqlNamespace).toHaveBeenCalledWith({
			adminUrl: "http://127.0.0.1:18182",
			namespace: "db-existing",
		});
		expect(insert).not.toHaveBeenCalled();
	});

	it("skips namespace reconciliation without a primary admin url", async () => {
		databasePlacementFindFirst.mockResolvedValue({
			databaseId: "db-existing",
			namespace: "db-existing",
			storageGroup: {
				replicas: [
					{
						role: "primary",
						httpUrl: "http://127.0.0.1:18180",
					},
				],
			},
		});

		const { ensureDatabasePlacement } = await loadStorageModule();

		await ensureDatabasePlacement({ databaseId: "db-existing" });

		expect(ensureLibsqlNamespace).not.toHaveBeenCalled();
		expect(insert).not.toHaveBeenCalled();
	});
});
