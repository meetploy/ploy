/**
 * Database subcommand for API
 *
 * Actions:
 *   tables [database]      List database tables
 *   analytics [database]   View database analytics and query insights
 */

import { ApiClientError, getApiClient } from "@/lib/api-client.js";

import type { paths } from "@/lib/api/v1.js";

// Response types from the API
type DatabasesListResponse =
	paths["/orgs/{id}/databases"]["get"]["responses"]["200"]["content"]["application/json"];
type DatabaseTablesResponse =
	paths["/projects/org/{orgId}/db/{databaseId}/tables"]["get"]["responses"]["200"]["content"]["application/json"];
type DatabaseSchemaResponse =
	paths["/projects/org/{orgId}/db/{databaseId}/schema"]["get"]["responses"]["200"]["content"]["application/json"];
type DatabaseInsightsResponse =
	paths["/projects/org/{orgId}/db/{databaseId}/insights"]["get"]["responses"]["200"]["content"]["application/json"];

export interface DbCommandOptions {
	action?: string;
	databaseId?: string;
	databaseName?: string;
	orgId?: string;
	projectId?: string;
	period?: string;
	limit?: number;
	showSchema?: boolean;
}

export function printDbHelp() {
	console.log("Usage: ploy api db <action> [options]");
	console.log("");
	console.log("Database operations via the Ploy API");
	console.log("");
	console.log("Actions:");
	console.log("  tables <database>      List tables in a database");
	console.log("  analytics <database>   View database analytics");
	console.log("  list                   List all databases (requires --org)");
	console.log("");
	console.log("Options:");
	console.log(
		"  --org <id>             Organization ID (required for most actions)",
	);
	console.log("  --project <id>         Project ID (optional filter for list)");
	console.log(
		"  --period <period>      Analytics period: 24h, 7d, 30d (default: 24h)",
	);
	console.log("  --limit <n>            Limit number of results (default: 20)");
	console.log(
		"  --schema               Show table schema details (for tables action)",
	);
	console.log("  -h, --help             Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy api db tables my-database --org org123");
	console.log("  ploy api db tables my-database --org org123 --schema");
	console.log("  ploy api db analytics my-database --org org123");
	console.log("  ploy api db analytics my-database --org org123 --period 7d");
	console.log("  ploy api db list --org org123");
}

export function parseDbArgs(args: string[]): DbCommandOptions {
	const options: DbCommandOptions = {};

	if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
		printDbHelp();
		process.exit(0);
	}

	// First positional arg is the action
	options.action = args[0];

	// Second positional arg is the database name/id (except for 'list')
	if (args[1] && !args[1].startsWith("-")) {
		options.databaseName = args[1];
	}

	// Parse remaining flags
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];

		if (arg === "--org") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --org requires a value");
				process.exit(1);
			}
			options.orgId = nextArg;
			i++;
		} else if (arg === "--project") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --project requires a value");
				process.exit(1);
			}
			options.projectId = nextArg;
			i++;
		} else if (arg === "--period") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --period requires a value");
				process.exit(1);
			}
			const validPeriods = ["24h", "7d", "30d"];
			if (!validPeriods.includes(nextArg)) {
				console.error(
					`Error: Invalid period. Valid options: ${validPeriods.join(", ")}`,
				);
				process.exit(1);
			}
			options.period = nextArg;
			i++;
		} else if (arg === "--limit") {
			const nextArg = args[i + 1];
			if (!nextArg || nextArg.startsWith("-")) {
				console.error("Error: --limit requires a number");
				process.exit(1);
			}
			const limit = parseInt(nextArg, 10);
			if (Number.isNaN(limit)) {
				console.error("Error: --limit must be a valid number");
				process.exit(1);
			}
			options.limit = limit;
			i++;
		} else if (arg === "--schema") {
			options.showSchema = true;
		} else if (arg === "-h" || arg === "--help") {
			printDbHelp();
			process.exit(0);
		}
	}

	return options;
}

async function listTables(options: DbCommandOptions): Promise<void> {
	const { databaseName, orgId, showSchema } = options;

	if (!databaseName) {
		console.error("Error: Database name/ID is required");
		console.error("");
		console.error("Usage: ploy api db tables <database>");
		process.exit(1);
	}

	if (!orgId) {
		console.error("Error: --org is required for database operations");
		console.error("");
		console.error("Usage: ploy api db tables <database> --org <org-id>");
		process.exit(1);
	}

	console.log(`Fetching tables for database: ${databaseName}...`);
	console.log("");

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/projects/org/{orgId}/db/{databaseId}/tables",
			{
				params: { path: { orgId, databaseId: databaseName } },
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
				params: { path: { orgId, databaseId: databaseName } },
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

async function viewAnalytics(options: DbCommandOptions): Promise<void> {
	const { databaseName, orgId, period = "24h", limit = 10 } = options;

	if (!databaseName) {
		console.error("Error: Database name/ID is required");
		console.error("");
		console.error("Usage: ploy api db analytics <database>");
		process.exit(1);
	}

	if (!orgId) {
		console.error("Error: --org is required for database operations");
		console.error("");
		console.error("Usage: ploy api db analytics <database> --org <org-id>");
		process.exit(1);
	}

	console.log(
		`Fetching analytics for database: ${databaseName} (${period})...`,
	);
	console.log("");

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/projects/org/{orgId}/db/{databaseId}/insights",
			{
				params: {
					path: { orgId, databaseId: databaseName },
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

async function listDatabases(options: DbCommandOptions): Promise<void> {
	if (!options.orgId) {
		console.error("Error: --org is required for listing databases");
		console.error("");
		console.error("Usage: ploy api db list --org <org-id>");
		process.exit(1);
	}

	try {
		const client = await getApiClient();
		const { data, error, response } = (await client.GET(
			"/orgs/{id}/databases",
			{
				params: {
					path: { id: options.orgId },
					query: options.projectId
						? { projectId: options.projectId }
						: undefined,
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

function truncateQuery(query: string, maxLength: number): string {
	const normalized = query.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) {
		return normalized;
	}
	return normalized.substring(0, maxLength - 3) + "...";
}

export async function dbCommand(options: DbCommandOptions): Promise<void> {
	const { action } = options;

	if (!action) {
		printDbHelp();
		process.exit(1);
	}

	switch (action) {
		case "tables":
			await listTables(options);
			break;

		case "analytics":
			await viewAnalytics(options);
			break;

		case "list":
			await listDatabases(options);
			break;

		case "-h":
		case "--help":
			printDbHelp();
			process.exit(0);
			break;

		default:
			console.error(`Unknown action: ${action}`);
			console.error("");
			console.error("Available actions: tables, analytics, list");
			console.error("");
			console.error("Run 'ploy api db --help' for more information");
			process.exit(1);
	}
}
