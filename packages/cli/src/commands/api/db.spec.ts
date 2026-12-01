import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDbCommand } from "./db.js";

// Mock the api-client module
const mockClient = {
	GET: vi.fn(),
	POST: vi.fn(),
	DELETE: vi.fn(),
};

const mockQuestion = vi.hoisted(() => vi.fn());

vi.mock("node:readline/promises", () => ({
	createInterface: vi.fn(() => ({ question: mockQuestion, close: vi.fn() })),
}));

vi.mock("@/lib/api-client.js", () => ({
	getApiClient: vi.fn(() => Promise.resolve(mockClient)),
	ApiClientError: class ApiClientError extends Error {
		public status: number;
		public code?: string;
		public constructor(message: string, status: number, code?: string) {
			super(message);
			this.status = status;
			this.code = code;
		}
	},
}));

function runDb(args: string[]): Promise<unknown> {
	return createDbCommand().parseAsync(args, { from: "user" });
}

describe("db command", () => {
	let consoleOutput: string[];
	let consoleErrorOutput: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);
	const originalStderrWrite = process.stderr.write.bind(process.stderr);

	beforeEach(() => {
		consoleOutput = [];
		consoleErrorOutput = [];
		console.log = (...args: unknown[]) => {
			consoleOutput.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			consoleErrorOutput.push(args.map(String).join(" "));
		};
		process.stderr.write = ((str: string) => {
			consoleErrorOutput.push(String(str));
			return true;
		}) as typeof process.stderr.write;
		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never;
		vi.clearAllMocks();
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		process.stderr.write = originalStderrWrite;
		process.exit = originalExit;
	});

	describe("db tables", () => {
		it("lists database tables", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					tables: [{ name: "users" }, { name: "posts" }, { name: "comments" }],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDb(["tables", "my-database", "--org", "org123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching tables for database: my-database...

				Tables
				======

				NAME                          ROWS        SIZE
				-------------------------------------------------------
				users                         -           -
				posts                         -           -
				comments                      -           -
				"
			`);
		});

		it("lists tables with schema", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					tables: [{ name: "users" }],
				},
				error: undefined,
				response: { status: 200 },
			}).mockResolvedValueOnce({
				data: {
					tables: [
						{
							name: "users",
							columns: [
								{
									name: "id",
									type: "INTEGER",
									notNull: true,
									primaryKey: true,
								},
								{
									name: "email",
									type: "TEXT",
									notNull: true,
									primaryKey: false,
								},
								{
									name: "name",
									type: "TEXT",
									notNull: false,
									primaryKey: false,
								},
							],
						},
					],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDb(["tables", "my-database", "--org", "org123", "--schema"]);

			// Note: Output has trailing spaces from padEnd() calls
			expect(consoleOutput).toMatchInlineSnapshot(`
			[
			  "Fetching tables for database: my-database...",
			  "",
			  "Tables",
			  "======",
			  "",
			  "Table: users",
			  "----------------------------------------",
			  "  COLUMN              TYPE           NULLABLE  PK",
			  "  --------------------------------------------------",
			  "  id                  INTEGER        NO        YES",
			  "  email               TEXT           NO        ",
			  "  name                TEXT           YES       ",
			  "",
			  "",
			]
		`);
		});

		it("handles empty tables", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { tables: [] },
				error: undefined,
				response: { status: 200 },
			});

			await runDb(["tables", "my-database", "--org", "org123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching tables for database: my-database...

				No tables found in this database."
			`);
		});

		it("requires database name", async () => {
			await expect(runDb(["tables", "--org", "org123"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toContain(
				"missing required argument 'database'",
			);
		});

		it("requires org ID", async () => {
			await expect(runDb(["tables", "my-database"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toContain(
				"required option '--org <id>' not specified",
			);
		});

		it("handles database not found", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Database not found" },
				response: { status: 404 },
			});

			await expect(
				runDb(["tables", "invalid-db", "--org", "org123"]),
			).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Database not found
				The database was not found. Check the database name/ID."
			`);
		});
	});

	describe("db analytics", () => {
		it("displays database analytics", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					timeRange: "24h",
					summary: {
						totalQueries: 15000,
						uniqueQueries: 50,
						totalDurationMs: 37500,
						totalRowsRead: 250000,
						totalRowsWritten: 5000,
					},
					topQueries: [
						{
							queryHash: "abc123",
							queryText: "SELECT * FROM users WHERE id = ?",
							queryType: "SELECT",
							totalCalls: 5000,
							totalDurationMs: 6000,
							avgDurationMs: 1.2,
							totalRowsRead: 5000,
							totalRowsWritten: 0,
						},
						{
							queryHash: "def456",
							queryText:
								"INSERT INTO posts (title, content, user_id) VALUES (?, ?, ?)",
							queryType: "INSERT",
							totalCalls: 500,
							totalDurationMs: 2750,
							avgDurationMs: 5.5,
							totalRowsRead: 0,
							totalRowsWritten: 500,
						},
					],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDb(["analytics", "my-database", "--org", "org123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching analytics for database: my-database (24h)...

				Database Analytics
				==================

				  Period:            24h
				  Total Queries:     15,000
				  Total Rows Read:   250,000
				  Total Rows Written: 5,000
				  Avg Query Duration: 2.50ms

				Top Queries by Total Duration
				-----------------------------

				1. SELECT * FROM users WHERE id = ?
				   Calls: 5,000
				   Avg Duration: 1.20ms
				   Total Duration: 6000.00ms
				   Rows Read: 5,000
				   Rows Written: 0

				2. INSERT INTO posts (title, content, user_id) VALUES (?, ?, ?)
				   Calls: 500
				   Avg Duration: 5.50ms
				   Total Duration: 2750.00ms
				   Rows Read: 0
				   Rows Written: 500
				"
			`);
		});

		it("handles analytics with no insights", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					timeRange: "24h",
					summary: {
						totalQueries: 0,
						uniqueQueries: 0,
						totalDurationMs: 0,
						totalRowsRead: 0,
						totalRowsWritten: 0,
					},
					topQueries: [],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDb([
				"analytics",
				"my-database",
				"--org",
				"org123",
				"--period",
				"24h",
			]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching analytics for database: my-database (24h)...

				Database Analytics
				==================

				  Period:            24h
				  Total Queries:     0
				  Total Rows Read:   0
				  Total Rows Written: 0
				  Avg Query Duration: 0.00ms
				"
			`);
		});

		it("rejects an invalid --period", async () => {
			await expect(
				runDb([
					"analytics",
					"my-database",
					"--org",
					"org123",
					"--period",
					"1y",
				]),
			).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toContain(
				"option '--period <period>' argument '1y' is invalid",
			);
		});

		it("requires org ID", async () => {
			await expect(runDb(["analytics", "my-database"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toContain(
				"required option '--org <id>' not specified",
			);
		});
	});

	describe("db list", () => {
		it("lists databases for an organization", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					databases: [
						{
							id: "db001",
							name: "production-db",
							region: "us-east-1",
							createdAt: "2024-01-10T08:00:00Z",
							updatedAt: "2024-01-10T08:00:00Z",
						},
						{
							id: "db002",
							name: "staging-db",
							region: "eu-west-1",
							createdAt: "2024-01-05T12:00:00Z",
							updatedAt: "2024-01-05T12:00:00Z",
						},
					],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDb(["list", "--org", "org123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"
				Databases
				=========

				ID                        NAME                     REGION         CREATED
				--------------------------------------------------------------------------------
				db001  production-db            us-east-1      1/10/2024
				db002  staging-db               eu-west-1      1/5/2024
				"
			`);
		});

		it("handles no databases", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { databases: [] },
				error: undefined,
				response: { status: 200 },
			});

			await runDb(["list", "--org", "org123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(
				`"No databases found."`,
			);
		});

		it("requires org ID", async () => {
			await expect(runDb(["list"])).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toContain(
				"required option '--org <id>' not specified",
			);
		});
	});

	describe("db delete", () => {
		const originalIsTTY = process.stdin.isTTY;
		const databases = {
			data: {
				databases: [
					{
						id: "db001",
						name: "production-db",
						region: "us-east-1",
						createdAt: "2024-01-10T08:00:00Z",
						updatedAt: "2024-01-10T08:00:00Z",
					},
					{
						id: "db002",
						name: "scratch",
						region: "us-east-1",
						createdAt: "2024-01-10T08:00:00Z",
						updatedAt: "2024-01-10T08:00:00Z",
					},
					{
						id: "db003",
						name: "scratch",
						region: "us-east-1",
						createdAt: "2024-01-10T08:00:00Z",
						updatedAt: "2024-01-10T08:00:00Z",
					},
				],
			},
			error: undefined,
			response: { status: 200 },
		};
		const deleted = {
			data: { message: "Database deleted", id: "db001", name: "production-db" },
			error: undefined,
			response: { status: 200 },
		};

		afterEach(() => {
			Object.defineProperty(process.stdin, "isTTY", {
				value: originalIsTTY,
				configurable: true,
			});
		});

		function setTTY(value: boolean) {
			Object.defineProperty(process.stdin, "isTTY", {
				value,
				configurable: true,
			});
		}

		it("deletes a database by ID with --yes", async () => {
			mockClient.GET.mockResolvedValueOnce(databases);
			mockClient.DELETE.mockResolvedValueOnce(deleted);

			await runDb(["delete", "db001", "--org", "org123", "--yes"]);

			expect(mockClient.DELETE).toHaveBeenCalledWith(
				"/projects/org/{orgId}/db/{databaseId}",
				{
					params: { path: { orgId: "org123", databaseId: "db001" } },
					body: { confirm: "DELETE" },
				},
			);
			expect(consoleOutput.join("\n")).toBe(
				"Deleted database production-db (db001).",
			);
		});

		it("resolves a unique database name", async () => {
			mockClient.GET.mockResolvedValueOnce(databases);
			mockClient.DELETE.mockResolvedValueOnce(deleted);

			await runDb([
				"delete",
				"production-db",
				"--org",
				"org123",
				"--yes",
				"--json",
			]);

			expect(mockClient.DELETE.mock.calls[0]?.[1]).toMatchObject({
				params: { path: { databaseId: "db001" } },
			});
			expect(JSON.parse(consoleOutput.join("\n"))).toEqual({
				id: "db001",
				name: "production-db",
				deleted: true,
			});
		});

		it("refuses an ambiguous name", async () => {
			mockClient.GET.mockResolvedValueOnce(databases);

			await expect(
				runDb(["delete", "scratch", "--org", "org123", "--yes"]),
			).rejects.toThrow("process.exit(1)");

			expect(mockClient.DELETE).not.toHaveBeenCalled();
			expect(consoleErrorOutput.join("\n")).toContain(
				"Several databases are named 'scratch' (db002, db003)",
			);
		});

		it("requires --yes without a terminal", async () => {
			setTTY(false);
			mockClient.GET.mockResolvedValueOnce(databases);

			await expect(
				runDb(["delete", "db001", "--org", "org123"]),
			).rejects.toThrow("process.exit(1)");

			expect(mockClient.DELETE).not.toHaveBeenCalled();
			expect(consoleErrorOutput.join("\n")).toContain(
				"Re-run with --yes to confirm.",
			);
		});

		it("deletes after the typed name matches", async () => {
			setTTY(true);
			mockQuestion.mockResolvedValueOnce("production-db\n");
			mockClient.GET.mockResolvedValueOnce(databases);
			mockClient.DELETE.mockResolvedValueOnce(deleted);

			await runDb(["delete", "db001", "--org", "org123"]);

			expect(mockQuestion).toHaveBeenCalledWith(
				"Type the database name 'production-db' to confirm deletion: ",
			);
			expect(mockClient.DELETE).toHaveBeenCalledTimes(1);
		});

		it("keeps the database when the typed name differs", async () => {
			setTTY(true);
			mockQuestion.mockResolvedValueOnce("staging-db");
			mockClient.GET.mockResolvedValueOnce(databases);

			await expect(
				runDb(["delete", "db001", "--org", "org123"]),
			).rejects.toThrow("process.exit(1)");

			expect(mockClient.DELETE).not.toHaveBeenCalled();
			expect(consoleErrorOutput.join("\n")).toContain(
				"The name did not match. Nothing was deleted.",
			);
		});

		it("reports a database a project still binds", async () => {
			mockClient.GET.mockResolvedValueOnce(databases);
			mockClient.DELETE.mockResolvedValueOnce({
				data: undefined,
				error: {
					message:
						"Database is still bound to web (proj1) as db binding DB. Remove the binding from ploy.yaml and redeploy, or delete the project, first.",
				},
				response: { status: 409 },
			});

			await expect(
				runDb(["delete", "db001", "--org", "org123", "--yes"]),
			).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toContain(
				"Database is still bound to web (proj1) as db binding DB.",
			);
		});
	});

	describe("unknown action", () => {
		it("shows error for unknown action", async () => {
			await expect(runDb(["unknown"])).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toContain(
				"unknown command 'unknown'",
			);
		});
	});
});
