import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiClientError } from "@/lib/api-client.js";

import { dbCommand, parseDbArgs } from "./db.js";

// Import after mocking

// Mock the api-client module
vi.mock("@/lib/api-client.js", () => ({
	api: {
		get: vi.fn(),
		post: vi.fn(),
	},
	ApiClientError: class ApiClientError extends Error {
		status: number;
		code?: string;
		constructor(message: string, status: number, code?: string) {
			super(message);
			this.status = status;
			this.code = code;
		}
	},
}));

describe("db command", () => {
	let consoleOutput: string[];
	let consoleErrorOutput: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit;

	beforeEach(() => {
		consoleOutput = [];
		consoleErrorOutput = [];
		console.log = (...args: unknown[]) => {
			consoleOutput.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			consoleErrorOutput.push(args.map(String).join(" "));
		};
		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${code})`);
		}) as never;
		vi.clearAllMocks();
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		process.exit = originalExit;
	});

	describe("parseDbArgs", () => {
		it("parses tables action with database name", () => {
			const options = parseDbArgs(["tables", "my-database"]);
			expect(options).toMatchInlineSnapshot(`
				{
				  "action": "tables",
				  "databaseName": "my-database",
				}
			`);
		});

		it("parses tables action with schema flag", () => {
			const options = parseDbArgs(["tables", "my-database", "--schema"]);
			expect(options).toMatchInlineSnapshot(`
				{
				  "action": "tables",
				  "databaseName": "my-database",
				  "showSchema": true,
				}
			`);
		});

		it("parses analytics action with period", () => {
			const options = parseDbArgs([
				"analytics",
				"my-database",
				"--period",
				"7d",
			]);
			expect(options).toMatchInlineSnapshot(`
				{
				  "action": "analytics",
				  "databaseName": "my-database",
				  "period": "7d",
				}
			`);
		});

		it("parses list action with project", () => {
			const options = parseDbArgs([
				"list",
				"--project",
				"proj123",
				"--limit",
				"5",
			]);
			expect(options).toMatchInlineSnapshot(`
				{
				  "action": "list",
				  "limit": 5,
				  "projectId": "proj123",
				}
			`);
		});
	});

	describe("dbCommand - tables", () => {
		it("lists database tables", async () => {
			vi.mocked(api.get).mockResolvedValueOnce({
				tables: [
					{ name: "users", rowCount: 1500, sizeBytes: 102400 },
					{ name: "posts", rowCount: 5000, sizeBytes: 512000 },
					{ name: "comments", rowCount: 25000, sizeBytes: 1048576 },
				],
			});

			await dbCommand({ action: "tables", databaseName: "my-database" });

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching tables for database: my-database...

				Tables
				======

				NAME                          ROWS        SIZE
				-------------------------------------------------------
				users                         1500        100 KB
				posts                         5000        500 KB
				comments                      25000       1 MB
				"
			`);
		});

		it("lists tables with schema", async () => {
			vi.mocked(api.get)
				.mockResolvedValueOnce({
					tables: [{ name: "users", rowCount: 100 }],
				})
				.mockResolvedValueOnce({
					schema: [
						{
							name: "users",
							columns: [
								{
									name: "id",
									type: "INTEGER",
									nullable: false,
									primaryKey: true,
								},
								{
									name: "email",
									type: "TEXT",
									nullable: false,
									primaryKey: false,
								},
								{
									name: "name",
									type: "TEXT",
									nullable: true,
									primaryKey: false,
								},
							],
						},
					],
				});

			await dbCommand({
				action: "tables",
				databaseName: "my-database",
				showSchema: true,
			});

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
			vi.mocked(api.get).mockResolvedValueOnce({ tables: [] });

			await dbCommand({ action: "tables", databaseName: "my-database" });

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching tables for database: my-database...

				No tables found in this database."
			`);
		});

		it("requires database name", async () => {
			await expect(dbCommand({ action: "tables" })).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Database name/ID is required

				Usage: ploy api db tables <database>"
			`);
		});

		it("handles database not found", async () => {
			vi.mocked(api.get).mockRejectedValueOnce(
				new ApiClientError("Database not found", 404),
			);

			await expect(
				dbCommand({ action: "tables", databaseName: "invalid-db" }),
			).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Database not found
				The database was not found. Check the database name/ID."
			`);
		});
	});

	describe("dbCommand - analytics", () => {
		it("displays database analytics", async () => {
			vi.mocked(api.get).mockResolvedValueOnce({
				period: "24h",
				totalQueries: 15000,
				totalRowsRead: 250000,
				totalRowsWritten: 5000,
				avgQueryDurationMs: 2.5,
				insights: [
					{
						query: "SELECT * FROM users WHERE id = ?",
						totalCalls: 5000,
						avgDurationMs: 1.2,
						maxDurationMs: 15.5,
						totalDurationMs: 6000,
						avgRowsRead: 1.0,
						avgRowsWritten: 0,
					},
					{
						query:
							"INSERT INTO posts (title, content, user_id) VALUES (?, ?, ?)",
						totalCalls: 500,
						avgDurationMs: 5.5,
						maxDurationMs: 25.0,
						totalDurationMs: 2750,
						avgRowsRead: 0,
						avgRowsWritten: 1.0,
					},
				],
			});

			await dbCommand({ action: "analytics", databaseName: "my-database" });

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
				   Max Duration: 15.50ms
				   Avg Rows Read: 1.0
				   Avg Rows Written: 0.0

				2. INSERT INTO posts (title, content, user_id) VALUES (?, ?, ?)
				   Calls: 500
				   Avg Duration: 5.50ms
				   Max Duration: 25.00ms
				   Avg Rows Read: 0.0
				   Avg Rows Written: 1.0
				"
			`);
		});

		it("handles analytics with no insights", async () => {
			vi.mocked(api.get).mockResolvedValueOnce({
				period: "1h",
				totalQueries: 0,
				totalRowsRead: 0,
				totalRowsWritten: 0,
				avgQueryDurationMs: 0,
				insights: [],
			});

			await dbCommand({
				action: "analytics",
				databaseName: "my-database",
				period: "1h",
			});

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching analytics for database: my-database (1h)...

				Database Analytics
				==================

				  Period:            1h
				  Total Queries:     0
				  Total Rows Read:   0
				  Total Rows Written: 0
				  Avg Query Duration: 0.00ms
				"
			`);
		});

		it("requires database name", async () => {
			await expect(dbCommand({ action: "analytics" })).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Database name/ID is required

				Usage: ploy api db analytics <database>"
			`);
		});
	});

	describe("dbCommand - list", () => {
		it("lists databases for a project", async () => {
			vi.mocked(api.get).mockResolvedValueOnce([
				{
					id: "db001",
					name: "production-db",
					region: "us-east-1",
					organizationId: "org123",
					createdAt: "2024-01-10T08:00:00Z",
				},
				{
					id: "db002",
					name: "staging-db",
					region: "eu-west-1",
					organizationId: "org123",
					createdAt: "2024-01-05T12:00:00Z",
				},
			]);

			await dbCommand({ action: "list", projectId: "proj123" });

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
			vi.mocked(api.get).mockResolvedValueOnce([]);

			await dbCommand({ action: "list", projectId: "proj123" });

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(
				`"No databases found."`,
			);
		});

		it("requires project ID", async () => {
			await expect(dbCommand({ action: "list" })).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: --project is required for listing databases

				Usage: ploy api db list --project <project-id>"
			`);
		});
	});

	describe("dbCommand - unknown action", () => {
		it("shows error for unknown action", async () => {
			await expect(dbCommand({ action: "unknown" })).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Unknown action: unknown

				Available actions: tables, analytics, list

				Run 'ploy api db --help' for more information"
			`);
		});
	});
});
