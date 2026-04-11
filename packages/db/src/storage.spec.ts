import { beforeEach, describe, expect, it, vi } from "vitest";

const databasePlacementFindFirst = vi.fn();
const storageGroupFindFirst = vi.fn();
const insert = vi.fn();
const deleteWhere = vi.fn();
const deleteMock = vi.fn(() => ({ where: deleteWhere }));
const insertValues = vi.fn();
const txInsert = vi.fn(() => ({ values: insertValues }));
const transaction = vi.fn(
	async (callback: (tx: unknown) => Promise<unknown>) =>
		await callback({
			delete: deleteMock,
			insert: txInsert,
		}),
);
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
		transaction,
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
	const originalEnv = { ...process.env };

	beforeEach(() => {
		process.env = { ...originalEnv };
		databasePlacementFindFirst.mockReset();
		storageGroupFindFirst.mockReset();
		insert.mockReset();
		deleteWhere.mockReset();
		deleteMock.mockReset();
		insertValues.mockReset();
		txInsert.mockReset();
		transaction.mockReset();
		transaction.mockImplementation(
			async (callback: (tx: unknown) => Promise<unknown>) =>
				await callback({
					delete: deleteMock,
					insert: txInsert,
				}),
		);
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

	it("syncs multiple replicas from plural env vars", async () => {
		process.env.LIBSQL_PRIMARY_HTTP_URL = "http://libsql-primary:8080";
		process.env.LIBSQL_PRIMARY_ADMIN_URL = "http://libsql-primary:8082";
		process.env.LIBSQL_PRIMARY_GRPC_URL = "http://libsql-primary:5001";
		process.env.LIBSQL_REPLICA_HTTP_URLS =
			"http://libsql-replica-1:8080,http://libsql-replica-2:8080";
		process.env.LIBSQL_REPLICA_ADMIN_URLS =
			"http://libsql-replica-1:8082,http://libsql-replica-2:8082";

		storageGroupFindFirst
			.mockResolvedValueOnce({
				id: "group-1",
				replicas: [],
			})
			.mockResolvedValueOnce({
				id: "group-1",
				replicas: [],
			});

		const { ensureDefaultLibsqlStorageGroup } = await loadStorageModule();

		await ensureDefaultLibsqlStorageGroup();

		expect(transaction).toHaveBeenCalledTimes(1);
		expect(deleteMock).toHaveBeenCalledTimes(1);
		expect(txInsert).toHaveBeenCalledWith(expect.anything());
		expect(insertValues).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					role: "primary",
					httpUrl: "http://libsql-primary:8080",
				}),
				expect.objectContaining({
					role: "replica",
					httpUrl: "http://libsql-replica-1:8080",
				}),
				expect.objectContaining({
					role: "replica",
					httpUrl: "http://libsql-replica-2:8080",
				}),
			]),
		);
	});

	it("uses both local replica defaults when replica env vars are unset", async () => {
		delete process.env.LIBSQL_PRIMARY_HTTP_URL;
		delete process.env.LIBSQL_PRIMARY_ADMIN_URL;
		delete process.env.LIBSQL_PRIMARY_GRPC_URL;
		delete process.env.LIBSQL_REPLICA_HTTP_URL;
		delete process.env.LIBSQL_REPLICA_ADMIN_URL;
		delete process.env.LIBSQL_REPLICA_GRPC_URL;
		delete process.env.LIBSQL_REPLICA_HTTP_URLS;
		delete process.env.LIBSQL_REPLICA_ADMIN_URLS;
		delete process.env.LIBSQL_REPLICA_GRPC_URLS;

		storageGroupFindFirst
			.mockResolvedValueOnce({
				id: "group-1",
				replicas: [],
			})
			.mockResolvedValueOnce({
				id: "group-1",
				replicas: [],
			});

		const { ensureDefaultLibsqlStorageGroup } = await loadStorageModule();

		await ensureDefaultLibsqlStorageGroup();

		expect(insertValues).toHaveBeenCalledWith(
			expect.arrayContaining([
				expect.objectContaining({
					role: "primary",
					httpUrl: "http://127.0.0.1:18180",
				}),
				expect.objectContaining({
					role: "replica",
					httpUrl: "http://127.0.0.1:28180",
				}),
				expect.objectContaining({
					role: "replica",
					httpUrl: "http://127.0.0.1:38180",
				}),
			]),
		);
	});
});
