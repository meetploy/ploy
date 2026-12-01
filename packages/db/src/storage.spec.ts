import { beforeEach, describe, expect, it, vi } from "vitest";

const databasePlacementFindFirst = vi.fn();
const databaseFindFirst = vi.fn();
const storageGroupFindFirst = vi.fn();
const insertValues = vi.fn();
const insertOnConflictDoNothing = vi.fn();
const insert = vi.fn(() => ({
	values: insertValues,
}));
const deleteWhere = vi.fn();
const deleteMock = vi.fn(() => ({ where: deleteWhere }));

const ensureTursoGroup = vi.fn();
const ensureTursoDatabase = vi.fn();
const tursoDatabaseExists = vi.fn();
const deleteTursoDatabase = vi.fn();
const getTursoGroupAuthToken = vi.fn(() => "group-token");
const getTursoDatabaseHttpUrl = vi.fn(
	(namespace: string) => `https://${namespace}.turso.test`,
);
const getTursoDatabaseName = vi.fn(
	(tursoCloudId: string) => `ploy-${tursoCloudId}`,
);
const getTursoGroupName = vi.fn(() => "default");

vi.mock("./db.js", () => ({
	db: {
		query: {
			database: {
				findFirst: databaseFindFirst,
			},
			databasePlacement: {
				findFirst: databasePlacementFindFirst,
			},
			storageGroup: {
				findFirst: storageGroupFindFirst,
			},
		},
		insert,
		delete: deleteMock,
	},
}));

vi.mock("./turso.js", () => ({
	deleteTursoDatabase,
	ensureTursoDatabase,
	ensureTursoGroup,
	getTursoDatabaseHttpUrl,
	getTursoDatabaseName,
	getTursoGroupAuthToken,
	getTursoGroupName,
	tursoDatabaseExists,
}));

async function loadStorageModule() {
	vi.resetModules();
	return await import("./storage.js");
}

describe("storage mode aware placement", () => {
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env = { ...originalEnv };
		databasePlacementFindFirst.mockReset();
		databaseFindFirst.mockReset();
		storageGroupFindFirst.mockReset();
		insertValues.mockReset();
		insertOnConflictDoNothing.mockReset();
		insertValues.mockReturnValue({
			onConflictDoNothing: insertOnConflictDoNothing,
		});
		insert.mockClear();
		deleteWhere.mockReset();
		deleteMock.mockClear();
		ensureTursoGroup.mockReset();
		ensureTursoDatabase.mockReset();
		tursoDatabaseExists.mockReset();
		deleteTursoDatabase.mockReset();
		getTursoGroupAuthToken.mockClear();
		getTursoDatabaseHttpUrl.mockClear();
		getTursoDatabaseName.mockClear();
		getTursoGroupName.mockClear();
	});

	it("returns null in basic mode", async () => {
		process.env.DB_STORAGE_MODE = "basic";

		const { ensureDatabasePlacement } = await loadStorageModule();

		await expect(
			ensureDatabasePlacement({ databaseId: "db-basic" }),
		).resolves.toBeNull();
		expect(databasePlacementFindFirst).not.toHaveBeenCalled();
		expect(ensureTursoDatabase).not.toHaveBeenCalled();
	});

	it("reconciles existing placements in turso mode", async () => {
		process.env.DB_STORAGE_MODE = "turso-cloud";

		databasePlacementFindFirst.mockResolvedValue({
			databaseId: "db-existing",
			namespace: "ploy-db-existing",
			storageGroupId: "group-1",
			storageGroup: {
				replicas: [],
			},
		});

		const { ensureDatabasePlacement } = await loadStorageModule();

		await ensureDatabasePlacement({ databaseId: "db-existing" });

		expect(ensureTursoDatabase).toHaveBeenCalledWith({
			name: "ploy-db-existing",
		});
		expect(insert).not.toHaveBeenCalled();
	});

	it("creates a placement and backing Turso database when missing", async () => {
		process.env.DB_STORAGE_MODE = "turso-cloud";

		databasePlacementFindFirst
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({
				databaseId: "db-new",
				namespace: "ploy-cloudid",
				storageGroupId: "group-1",
				storageGroup: {
					replicas: [],
				},
			});

		databaseFindFirst.mockResolvedValue({
			tursoCloudId: "cloudid",
		});

		storageGroupFindFirst.mockResolvedValue({
			id: "group-1",
			name: "default",
			replicas: [],
		});
		tursoDatabaseExists.mockResolvedValue(false);

		const { ensureDatabasePlacement } = await loadStorageModule();

		await ensureDatabasePlacement({ databaseId: "db-new" });

		expect(ensureTursoGroup).toHaveBeenCalledTimes(1);
		expect(getTursoDatabaseName).toHaveBeenCalledWith("cloudid");
		expect(ensureTursoDatabase).toHaveBeenCalledWith({
			name: "ploy-cloudid",
		});
		expect(insertValues).toHaveBeenCalledWith({
			databaseId: "db-new",
			storageGroupId: "group-1",
			namespace: "ploy-cloudid",
		});
	});

	it("refuses an existing placement of a database being deleted", async () => {
		process.env.DB_STORAGE_MODE = "turso-cloud";

		databasePlacementFindFirst.mockResolvedValue({
			databaseId: "db-deleting",
			namespace: "ploy-db-deleting",
			storageGroupId: "group-1",
			database: { deletingAt: new Date() },
			storageGroup: { replicas: [] },
		});

		const { ensureDatabasePlacement } = await loadStorageModule();

		await expect(
			ensureDatabasePlacement({ databaseId: "db-deleting" }),
		).rejects.toThrow("Database db-deleting is being deleted");
		expect(ensureTursoDatabase).not.toHaveBeenCalled();
	});

	it("refuses to create a placement for a database being deleted", async () => {
		process.env.DB_STORAGE_MODE = "turso-cloud";

		databasePlacementFindFirst.mockResolvedValue(null);
		databaseFindFirst.mockResolvedValue({
			tursoCloudId: "cloudid",
			deletingAt: new Date(),
		});
		storageGroupFindFirst.mockResolvedValue({
			id: "group-1",
			name: "default",
			replicas: [],
		});

		const { ensureDatabasePlacement } = await loadStorageModule();

		await expect(
			ensureDatabasePlacement({ databaseId: "db-deleting" }),
		).rejects.toThrow("Database db-deleting is being deleted");
		expect(ensureTursoDatabase).not.toHaveBeenCalled();
		expect(insert).not.toHaveBeenCalled();
	});

	it("resolves Turso placements into authenticated primary endpoints", async () => {
		process.env.DB_STORAGE_MODE = "turso-cloud";

		databasePlacementFindFirst.mockResolvedValue({
			databaseId: "db-read",
			namespace: "ploy-db-read",
			storageGroupId: "group-1",
			storageGroup: {
				replicas: [],
			},
		});

		const { getDatabasePlacementWithPrimary } = await loadStorageModule();
		const placement = await getDatabasePlacementWithPrimary("db-read");

		expect(placement).toMatchObject({
			namespace: "ploy-db-read",
			url: "https://ploy-db-read.turso.test",
			authToken: "group-token",
		});
	});
});

describe("deleteTursoDatabaseStorage", () => {
	beforeEach(() => {
		databasePlacementFindFirst.mockReset();
		databaseFindFirst.mockReset();
		deleteTursoDatabase.mockReset();
		getTursoDatabaseName.mockClear();
	});

	it("drops the placement's namespace", async () => {
		databasePlacementFindFirst.mockResolvedValue({ namespace: "ploy-placed" });

		const { deleteTursoDatabaseStorage } = await loadStorageModule();

		await expect(deleteTursoDatabaseStorage("db-placed")).resolves.toBe(
			"ploy-placed",
		);
		expect(deleteTursoDatabase).toHaveBeenCalledWith("ploy-placed");
		expect(databaseFindFirst).not.toHaveBeenCalled();
	});

	it("falls back to the derived name without a placement", async () => {
		databasePlacementFindFirst.mockResolvedValue(undefined);
		databaseFindFirst.mockResolvedValue({ tursoCloudId: "cloudid" });

		const { deleteTursoDatabaseStorage } = await loadStorageModule();

		await expect(deleteTursoDatabaseStorage("db-unplaced")).resolves.toBe(
			"ploy-cloudid",
		);
		expect(deleteTursoDatabase).toHaveBeenCalledWith("ploy-cloudid");
	});

	it("does nothing when the database is already gone", async () => {
		databasePlacementFindFirst.mockResolvedValue(undefined);
		databaseFindFirst.mockResolvedValue(undefined);

		const { deleteTursoDatabaseStorage } = await loadStorageModule();

		await expect(deleteTursoDatabaseStorage("db-gone")).resolves.toBeNull();
		expect(deleteTursoDatabase).not.toHaveBeenCalled();
	});
});
