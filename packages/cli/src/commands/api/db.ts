/**
 * Database subcommand for API
 */

import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";

import { Command, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";
import { parseIntStrict } from "@/lib/cli.js";

import { isReadOnlySql, splitSqlStatements } from "@meetploy/shared";

import type { paths } from "@/lib/api/v1.js";

// Response types from the API
type DatabasesListResponse =
	paths["/orgs/{id}/databases"]["get"]["responses"]["200"]["content"]["application/json"];
type DeleteDatabaseResponse =
	paths["/orgs/org/{orgId}/db/{databaseId}"]["delete"]["responses"]["200"]["content"]["application/json"];
type DatabaseTablesResponse =
	paths["/projects/org/{orgId}/db/{databaseId}/tables"]["get"]["responses"]["200"]["content"]["application/json"];
type DatabaseSchemaResponse =
	paths["/projects/org/{orgId}/db/{databaseId}/schema"]["get"]["responses"]["200"]["content"]["application/json"];
type DatabaseInsightsResponse =
	paths["/projects/org/{orgId}/db/{databaseId}/insights"]["get"]["responses"]["200"]["content"]["application/json"];

export interface DbTablesOptions {
	org: string;
	schema?: boolean;
}

export interface DbAnalyticsOptions {
	org: string;
	period?: string;
	limit?: number;
}

export interface DbListOptions {
	org: string;
	project?: string;
}

export interface DbDeleteOptions {
	org: string;
	yes?: boolean;
	json?: boolean;
}

export interface DbQueryOptions {
	org: string;
	file?: string;
	yes?: boolean;
	json?: boolean;
}

// The API schema only declares part of the meta the database returns.
interface DbQueryResult {
	results: Record<string, unknown>[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
		changes?: number;
		last_row_id?: number;
	};
	error?: string;
}

export function createDbCommand(): Command {
	const db = new Command("db")
		.alias("database")
		.description("Database operations via the Ploy API");

	db.command("tables <database>")
		.description("List tables in a database")
		.requiredOption("--org <id>", "Organization ID")
		.option("--schema", "Show table schema details")
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api db tables my-database --org org123",
				"  ploy api db tables my-database --org org123 --schema",
			].join("\n"),
		)
		.action(async (database: string, options: DbTablesOptions) => {
			await listTables(database, options);
		});

	db.command("analytics <database>")
		.description("View database analytics")
		.requiredOption("--org <id>", "Organization ID")
		.addOption(
			new Option("--period <period>", "Analytics period (default: 24h)")
				.choices(["24h", "7d", "30d"])
				.default("24h"),
		)
		.option(
			"--limit <n>",
			"Limit number of results (default: 10)",
			parseIntStrict,
		)
		.addHelpText(
			"after",
			[
				"",
				"Examples:",
				"  ploy api db analytics my-database --org org123",
				"  ploy api db analytics my-database --org org123 --period 7d",
			].join("\n"),
		)
		.action(async (database: string, options: DbAnalyticsOptions) => {
			await viewAnalytics(database, options);
		});

	db.command("query <database> [sql]")
		.alias("exec")
		.description("Run SQL against a database")
		.requiredOption("--org <id>", "Organization ID")
		.option("--file <path>", "Read the SQL from a file")
		.option("--yes", "Run SQL that writes without asking for confirmation")
		.option("--json", "Print the raw results and meta as JSON")
		.addHelpText(
			"after",
			[
				"",
				"<database> is a database ID, or a name that is unique in the",
				"organization. The SQL comes from the [sql] argument, --file, or stdin.",
				"Several statements separated by semicolons run one after another and",
				"stop at the first error.",
				"",
				"SQL that is not a read (SELECT, VALUES, EXPLAIN, WITH ... SELECT or an",
				"informational PRAGMA) asks for confirmation first. Without a terminal,",
				"or when the SQL comes from stdin, pass --yes to run it.",
				"",
				"Examples:",
				'  ploy api db query my-database "select * from users limit 10" --org org123',
				"  ploy api db query my-database --file migration.sql --org org123 --yes",
				'  echo "select count(*) from users" | ploy api db query db123 --org org123 --json',
			].join("\n"),
		)
		.action(
			async (
				database: string,
				sql: string | undefined,
				options: DbQueryOptions,
			) => {
				await queryDatabase(database, sql, options);
			},
		);

	db.command("list")
		.description("List all databases in an organization")
		.requiredOption("--org <id>", "Organization ID")
		.option("--project <id>", "Filter by project ID")
		.action(async (options: DbListOptions) => {
			await listDatabases(options);
		});

	db.command("delete <database>")
		.aliases(["rm", "remove"])
		.description(
			"Delete a database and its storage (organization owners and admins only, irreversible)",
		)
		.requiredOption("--org <id>", "Organization ID")
		.option("--yes", "Skip the interactive confirmation")
		.option("--json", "Output as JSON")
		.addHelpText(
			"after",
			[
				"",
				"<database> is a database ID, or a name that is unique in the",
				"organization. A database a project still binds (ploy.yaml `db` or",
				"`auth`) cannot be deleted; remove the binding and redeploy, or delete",
				"the project, first. This cannot be undone.",
				"",
				"Examples:",
				"  ploy api db delete db123 --org org123",
				"  ploy api db delete db123 --org org123 --yes --json",
			].join("\n"),
		)
		.action(async (database: string, options: DbDeleteOptions) => {
			await deleteDatabase(database, options);
		});

	return db;
}

export async function listTables(
	databaseName: string,
	options: DbTablesOptions,
): Promise<void> {
	const { org: orgId, schema: showSchema } = options;

	console.log(`Fetching tables for database: ${databaseName}...`);
	console.log("");

	try {
		const client = await getApiClient();
		const { id: databaseId } = await resolveDatabase(
			client,
			orgId,
			databaseName,
		);
		const { data, error, response } = (await client.GET(
			"/projects/org/{orgId}/db/{databaseId}/tables",
			{
				params: { path: { orgId, databaseId } },
			},
		)) as {
			data?: DatabaseTablesResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to fetch tables",
				response.status,
			);
		}

		const tablesResult = data;
		if (!tablesResult.tables || tablesResult.tables.length === 0) {
			console.log("No tables found in this database.");
			return;
		}

		console.log("Tables");
		console.log("======");
		console.log("");

		if (showSchema) {
			// Fetch schema details
			const {
				data: schemaData,
				error: schemaError,
				response: schemaResponse,
			} = (await client.GET("/projects/org/{orgId}/db/{databaseId}/schema", {
				params: { path: { orgId, databaseId } },
			})) as {
				data?: DatabaseSchemaResponse;
				error?: { message?: string };
				response: Response;
			};

			if (schemaError || !schemaData) {
				throw new ApiClientError(
					schemaError?.message ?? "Failed to fetch schema",
					schemaResponse.status,
				);
			}

			const schemaResult = schemaData;
			for (const table of schemaResult.tables) {
				console.log(`Table: ${String(table.name)}`);
				console.log("-".repeat(40));

				// Column header
				console.log(
					"  " +
						"COLUMN".padEnd(20) +
						"TYPE".padEnd(15) +
						"NULLABLE".padEnd(10) +
						"PK",
				);
				console.log("  " + "-".repeat(50));

				for (const col of table.columns) {
					const nullable = col.notNull ? "NO" : "YES";
					const pk = col.primaryKey ? "YES" : "";
					console.log(
						"  " +
							String(col.name).padEnd(20) +
							String(col.type).padEnd(15) +
							nullable.padEnd(10) +
							pk,
					);
				}
				console.log("");
			}
		} else {
			// Simple table list
			console.log("NAME".padEnd(30) + "ROWS".padEnd(12) + "SIZE");
			console.log("-".repeat(55));

			for (const table of tablesResult.tables) {
				// The API only returns table name, not row count or size
				console.log(String(table.name).padEnd(30) + "-".padEnd(12) + "-");
			}
		}
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The database was not found. Check the database name/ID.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

export async function viewAnalytics(
	databaseName: string,
	options: DbAnalyticsOptions,
): Promise<void> {
	const { org: orgId, period = "24h", limit = 10 } = options;

	console.log(
		`Fetching analytics for database: ${databaseName} (${period})...`,
	);
	console.log("");

	try {
		const client = await getApiClient();
		const { id: databaseId } = await resolveDatabase(
			client,
			orgId,
			databaseName,
		);
		const { data, error, response } = (await client.GET(
			"/projects/org/{orgId}/db/{databaseId}/insights",
			{
				params: {
					path: { orgId, databaseId },
					query: {
						timeRange: period as "24h" | "7d" | "30d",
						limit: limit.toString(),
					},
				},
			},
		)) as {
			data?: DatabaseInsightsResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to fetch analytics",
				response.status,
			);
		}

		const insightsResult = data;

		console.log("Database Analytics");
		console.log("==================");
		console.log("");
		console.log(`  Period:            ${String(insightsResult.timeRange)}`);
		console.log(
			`  Total Queries:     ${String(insightsResult.summary.totalQueries.toLocaleString())}`,
		);
		console.log(
			`  Total Rows Read:   ${String(insightsResult.summary.totalRowsRead.toLocaleString())}`,
		);
		console.log(
			`  Total Rows Written: ${String(insightsResult.summary.totalRowsWritten.toLocaleString())}`,
		);
		const avgDuration =
			insightsResult.summary.totalQueries > 0
				? insightsResult.summary.totalDurationMs /
					insightsResult.summary.totalQueries
				: 0;
		console.log(`  Avg Query Duration: ${avgDuration.toFixed(2)}ms`);
		console.log("");

		if (insightsResult.topQueries && insightsResult.topQueries.length > 0) {
			console.log("Top Queries by Total Duration");
			console.log("-----------------------------");
			console.log("");

			for (let i = 0; i < insightsResult.topQueries.length; i++) {
				const insight = insightsResult.topQueries[i];
				console.log(
					`${String(i + 1)}. ${truncateQuery(String(insight.queryText), 60)}`,
				);
				console.log(`   Calls: ${String(insight.totalCalls.toLocaleString())}`);
				console.log(
					`   Avg Duration: ${String(insight.avgDurationMs.toFixed(2))}ms`,
				);
				console.log(
					`   Total Duration: ${String(insight.totalDurationMs.toFixed(2))}ms`,
				);
				console.log(
					`   Rows Read: ${String(insight.totalRowsRead.toLocaleString())}`,
				);
				console.log(
					`   Rows Written: ${String(insight.totalRowsWritten.toLocaleString())}`,
				);
				console.log("");
			}
		}
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"The database was not found. Check the database name/ID.",
				);
			}
		} else {
			throw error;
		}
		process.exit(1);
	}
}

export async function listDatabases(options: DbListOptions): Promise<void> {
	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/orgs/{id}/databases",
			{
				params: {
					path: { id: options.org },
					query: options.project ? { projectId: options.project } : undefined,
				},
			},
		)) as {
			data?: DatabasesListResponse;
			error?: { message?: string };
			response: Response;
		};

		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to list databases",
				response.status,
			);
		}

		const databases = data.databases;

		if (!databases || databases.length === 0) {
			console.log("No databases found.");
			return;
		}

		console.log("");
		console.log("Databases");
		console.log("=========");
		console.log("");

		console.log(
			"ID".padEnd(26) + "NAME".padEnd(25) + "REGION".padEnd(15) + "CREATED",
		);
		console.log("-".repeat(80));

		for (const db of databases) {
			const id = String(db.id).substring(0, Math.min(24, String(db.id).length));
			const name = String(db.name)
				.substring(0, Math.min(23, String(db.name).length))
				.padEnd(25);
			const region = (String(db.region) || "-").padEnd(15);
			const created = db.createdAt
				? new Date(String(db.createdAt)).toLocaleDateString()
				: "-";

			console.log(`${id}  ${name}${region}${created}`);
		}
		console.log("");
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
		} else {
			throw error;
		}
		process.exit(1);
	}
}

async function confirmDatabaseName(expected: string): Promise<boolean> {
	const rl = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = await rl.question(
			`Type the database name '${expected}' to confirm deletion: `,
		);
		return answer.trim() === expected;
	} finally {
		rl.close();
	}
}

// Accepts a database ID or, when it is unique in the organization, its name.
async function resolveDatabase(
	client: Awaited<ReturnType<typeof getApiClient>>,
	orgId: string,
	database: string,
): Promise<DatabasesListResponse["databases"][number]> {
	const { data, error, response } = (await client.GET("/orgs/{id}/databases", {
		params: { path: { id: orgId } },
	})) as {
		data?: DatabasesListResponse;
		error?: { message?: string };
		response: Response;
	};
	if (error || !data) {
		throw new ApiClientError(
			error?.message ?? "Failed to list databases",
			response.status,
		);
	}

	const byId = data.databases.find((candidate) => candidate.id === database);
	if (byId) {
		return byId;
	}
	const byName = data.databases.filter(
		(candidate) => candidate.name === database,
	);
	if (byName.length > 1) {
		throw new ApiClientError(
			`Several databases are named '${database}' (${byName.map((candidate) => candidate.id).join(", ")}). Pass the database ID instead.`,
			409,
		);
	}
	if (byName.length === 0) {
		throw new ApiClientError(`Database '${database}' not found`, 404);
	}
	return byName[0];
}

export async function deleteDatabase(
	databaseRef: string,
	options: DbDeleteOptions,
): Promise<void> {
	try {
		const client = await getApiClient();
		const database = await resolveDatabase(client, options.org, databaseRef);

		if (!options.yes) {
			if (!process.stdin.isTTY) {
				console.error(
					`Error: Deleting '${database.name}' is irreversible. Re-run with --yes to confirm.`,
				);
				process.exit(1);
			}
			console.log("");
			console.log(
				`This permanently deletes the database '${database.name}' (${database.id})`,
			);
			console.log("and all of its data. This cannot be undone.");
			console.log("");
			if (!(await confirmDatabaseName(database.name))) {
				console.error("Error: The name did not match. Nothing was deleted.");
				process.exit(1);
			}
		}

		// Under /projects, the project-role middleware reads "org" as a project
		// id and rejects every DELETE, so use the /orgs mount.
		const { data, error, response } = (await client.DELETE(
			"/orgs/org/{orgId}/db/{databaseId}",
			{
				params: { path: { orgId: options.org, databaseId: database.id } },
				body: { confirm: "DELETE" },
			},
		)) as {
			data?: DeleteDatabaseResponse;
			error?: { message?: string };
			response: Response;
		};
		if (error || !data) {
			throw new ApiClientError(
				error?.message ?? "Failed to delete database",
				response.status,
			);
		}

		if (options.json) {
			console.log(
				JSON.stringify(
					{ id: database.id, name: database.name, deleted: true },
					null,
					2,
				),
			);
			return;
		}
		console.log(`Deleted database ${database.name} (${database.id}).`);
	} catch (error) {
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 403) {
				console.error(
					"Only organization owners and admins can delete a database.",
				);
			} else if (error.status === 404) {
				console.error(
					"Run 'ploy api db list --org <id>' to see available databases.",
				);
			}
			process.exit(1);
		}
		throw error;
	}
}

// A problem with the SQL input itself, reported without a stack trace.
class QueryInputError extends Error {}

async function readQueryText(
	sqlArgument: string | undefined,
	file: string | undefined,
): Promise<{ sql: string; fromStdin: boolean }> {
	if (sqlArgument !== undefined && file !== undefined) {
		throw new QueryInputError(
			"Pass the SQL as an argument or with --file, not both.",
		);
	}
	if (sqlArgument !== undefined) {
		return { sql: sqlArgument, fromStdin: false };
	}
	if (file !== undefined) {
		return { sql: await readFile(file, "utf8"), fromStdin: false };
	}
	if (process.stdin.isTTY) {
		throw new QueryInputError(
			"No SQL given. Pass it as an argument, with --file <path>, or on stdin.",
		);
	}
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	}
	return { sql: Buffer.concat(chunks).toString("utf8"), fromStdin: true };
}

async function confirmWrite(databaseName: string): Promise<boolean> {
	// Prompt on stderr so --json output on stdout stays parseable.
	const rl = createInterface({
		input: process.stdin,
		output: process.stderr,
	});
	try {
		const answer = await rl.question(
			`This SQL can change data in '${databaseName}'. Run it? [y/N] `,
		);
		return ["y", "yes"].includes(answer.trim().toLowerCase());
	} finally {
		rl.close();
	}
}

function formatCell(value: unknown): string {
	if (value === null || value === undefined) {
		return "NULL";
	}
	const text =
		typeof value === "object" ? JSON.stringify(value) : String(value);
	const singleLine = text.replace(/\s*\r?\n\s*/g, " ");
	return singleLine.length > 80
		? `${singleLine.substring(0, 79)}…`
		: singleLine;
}

function printRows(rows: Record<string, unknown>[]): void {
	const columns: string[] = [];
	for (const row of rows) {
		for (const key of Object.keys(row)) {
			if (!columns.includes(key)) {
				columns.push(key);
			}
		}
	}
	const cells = rows.map((row) => columns.map((key) => formatCell(row[key])));
	const widths = columns.map((column, index) =>
		Math.max(column.length, ...cells.map((line) => line[index].length)),
	);
	const render = (values: string[]) =>
		values
			.map((value, index) => value.padEnd(widths[index]))
			.join("  ")
			.trimEnd();

	console.log(render(columns));
	console.log(render(widths.map((width) => "-".repeat(width))));
	for (const line of cells) {
		console.log(render(line));
	}
}

function summarizeResult(result: DbQueryResult): string {
	const rowCount = result.results.length;
	const parts = [
		`${rowCount.toLocaleString()} ${rowCount === 1 ? "row" : "rows"}`,
		`rows read ${result.meta.rows_read.toLocaleString()}`,
		`rows written ${result.meta.rows_written.toLocaleString()}`,
	];
	if (result.meta.changes !== undefined) {
		parts.push(`changes ${result.meta.changes.toLocaleString()}`);
	}
	parts.push(`${result.meta.duration.toFixed(1)}ms`);
	return `(${parts.join(", ")})`;
}

export async function queryDatabase(
	databaseRef: string,
	sqlArgument: string | undefined,
	options: DbQueryOptions,
): Promise<void> {
	try {
		const { sql, fromStdin } = await readQueryText(sqlArgument, options.file);
		const query = sql.trim();
		const statements = splitSqlStatements(query);
		if (statements.length === 0) {
			throw new QueryInputError("The SQL is empty.");
		}

		const client = await getApiClient();
		const database = await resolveDatabase(client, options.org, databaseRef);

		if (!options.yes && !isReadOnlySql(query)) {
			if (fromStdin || !process.stdin.isTTY) {
				console.error(
					`Error: This SQL can change data in '${database.name}'. Re-run with --yes to run it.`,
				);
				process.exit(1);
			}
			if (!(await confirmWrite(database.name))) {
				console.error("Error: Cancelled. Nothing was run.");
				process.exit(1);
			}
		}

		const { data, error, response } = (await client.POST(
			"/orgs/org/{orgId}/db/{databaseId}/query",
			{
				params: { path: { orgId: options.org, databaseId: database.id } },
				body: { query, multiple: statements.length > 1 },
			},
		)) as {
			data?: DbQueryResult | DbQueryResult[];
			error?: Partial<DbQueryResult> & { message?: string };
			response: Response;
		};

		// A failed statement comes back as a result with success: false, on a
		// 200 or a 500 depending on where it failed.
		const payload = data ?? (error?.success === false ? error : undefined);
		if (!payload) {
			throw new ApiClientError(
				error?.message ?? "Failed to run the query",
				response.status,
			);
		}
		const results = (Array.isArray(payload) ? payload : [payload]).map(
			(result) => ({
				...result,
				results: result.results ?? [],
				success: result.success ?? false,
				meta: {
					duration: 0,
					rows_read: 0,
					rows_written: 0,
					...result.meta,
				},
			}),
		);
		const failed = results.find((result) => !result.success);

		if (options.json) {
			console.log(JSON.stringify(payload, null, 2));
		} else {
			results.forEach((result, index) => {
				if (results.length > 1) {
					if (index > 0) {
						console.log("");
					}
					console.log(`-- Statement ${String(index + 1)}`);
				}
				if (!result.success) {
					return;
				}
				if (result.results.length > 0) {
					printRows(result.results);
				}
				console.log(summarizeResult(result));
			});
		}

		if (failed) {
			console.error(`Error: ${failed.error ?? "The query failed"}`);
			process.exit(1);
		}
	} catch (error) {
		if (error instanceof QueryInputError) {
			console.error(`Error: ${error.message}`);
			process.exit(1);
		}
		if (error instanceof ApiClientError) {
			console.error(`Error: ${error.message}`);
			if (error.status === 404) {
				console.error(
					"Run 'ploy api db list --org <id>' to see available databases.",
				);
			}
			process.exit(1);
		}
		if (
			error instanceof Error &&
			(error as NodeJS.ErrnoException).code === "ENOENT"
		) {
			console.error(`Error: ${error.message}`);
			process.exit(1);
		}
		throw error;
	}
}

function truncateQuery(query: string, maxLength: number): string {
	const normalized = query.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) {
		return normalized;
	}
	return normalized.substring(0, maxLength - 3) + "...";
}
