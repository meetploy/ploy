/**
 * Database subcommand for API
 *
 * Actions:
 *   tables [database]      List database tables
 *   analytics [database]   View database analytics and query insights
 */

import { api, ApiClientError } from "@/lib/api-client.js";

// Types for API responses
interface DatabaseTable {
	name: string;
	rowCount?: number;
	sizeBytes?: number;
}

interface TableSchema {
	name: string;
	columns: Array<{
		name: string;
		type: string;
		nullable: boolean;
		primaryKey: boolean;
	}>;
}

interface DatabaseTablesResponse {
	tables: DatabaseTable[];
}

interface DatabaseSchemaResponse {
	schema: TableSchema[];
}

interface QueryInsight {
	query: string;
	totalCalls: number;
	avgDurationMs: number;
	maxDurationMs: number;
	totalDurationMs: number;
	avgRowsRead: number;
	avgRowsWritten: number;
}

interface DatabaseAnalyticsResponse {
	period: string;
	totalQueries: number;
	totalRowsRead: number;
	totalRowsWritten: number;
	avgQueryDurationMs: number;
	insights: QueryInsight[];
}

interface Database {
	id: string;
	name: string;
	region: string;
	organizationId: string;
	createdAt: string;
}

export interface DbCommandOptions {
	action?: string;
	databaseId?: string;
	databaseName?: string;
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
	console.log(
		"  list                   List all databases (requires --project)",
	);
	console.log("");
	console.log("Options:");
	console.log("  --project <id>         Project ID (for list action)");
	console.log(
		"  --period <period>      Analytics period: 1h, 24h, 7d, 30d (default: 24h)",
	);
	console.log("  --limit <n>            Limit number of results (default: 20)");
	console.log(
		"  --schema               Show table schema details (for tables action)",
	);
	console.log("  -h, --help             Show this help message");
	console.log("");
	console.log("Examples:");
	console.log("  ploy api db tables my-database");
	console.log("  ploy api db tables my-database --schema");
	console.log("  ploy api db analytics my-database");
	console.log("  ploy api db analytics my-database --period 7d");
	console.log("  ploy api db list --project proj123");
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

		if (arg === "--project") {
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
			const validPeriods = ["1h", "24h", "7d", "30d"];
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
	const { databaseName, showSchema } = options;

	if (!databaseName) {
		console.error("Error: Database name/ID is required");
		console.error("");
		console.error("Usage: ploy api db tables <database>");
		process.exit(1);
	}

	console.log(`Fetching tables for database: ${databaseName}...`);
	console.log("");

	try {
		const response = await api.get<DatabaseTablesResponse>(
			`/databases/${databaseName}/tables`,
		);

		if (!response.tables || response.tables.length === 0) {
			console.log("No tables found in this database.");
			return;
		}

		console.log("Tables");
		console.log("======");
		console.log("");

		if (showSchema) {
			// Fetch schema details
			const schemaResponse = await api.get<DatabaseSchemaResponse>(
				`/databases/${databaseName}/schema`,
			);

			for (const table of schemaResponse.schema) {
				console.log(`Table: ${table.name}`);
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
					const nullable = col.nullable ? "YES" : "NO";
					const pk = col.primaryKey ? "YES" : "";
					console.log(
						"  " +
							col.name.padEnd(20) +
							col.type.padEnd(15) +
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

			for (const table of response.tables) {
				const rows =
					table.rowCount !== undefined ? String(table.rowCount) : "-";
				const size =
					table.sizeBytes !== undefined ? formatBytes(table.sizeBytes) : "-";
				console.log(table.name.padEnd(30) + rows.padEnd(12) + size);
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
	const { databaseName, period = "24h", limit = 10 } = options;

	if (!databaseName) {
		console.error("Error: Database name/ID is required");
		console.error("");
		console.error("Usage: ploy api db analytics <database>");
		process.exit(1);
	}

	console.log(
		`Fetching analytics for database: ${databaseName} (${period})...`,
	);
	console.log("");

	try {
		const response = await api.get<DatabaseAnalyticsResponse>(
			`/databases/${databaseName}/analytics`,
			{ period, limit },
		);

		console.log("Database Analytics");
		console.log("==================");
		console.log("");
		console.log(`  Period:            ${response.period}`);
		console.log(
			`  Total Queries:     ${response.totalQueries.toLocaleString()}`,
		);
		console.log(
			`  Total Rows Read:   ${response.totalRowsRead.toLocaleString()}`,
		);
		console.log(
			`  Total Rows Written: ${response.totalRowsWritten.toLocaleString()}`,
		);
		console.log(
			`  Avg Query Duration: ${response.avgQueryDurationMs.toFixed(2)}ms`,
		);
		console.log("");

		if (response.insights && response.insights.length > 0) {
			console.log("Top Queries by Total Duration");
			console.log("-----------------------------");
			console.log("");

			for (let i = 0; i < response.insights.length; i++) {
				const insight = response.insights[i];
				console.log(`${i + 1}. ${truncateQuery(insight.query, 60)}`);
				console.log(`   Calls: ${insight.totalCalls.toLocaleString()}`);
				console.log(`   Avg Duration: ${insight.avgDurationMs.toFixed(2)}ms`);
				console.log(`   Max Duration: ${insight.maxDurationMs.toFixed(2)}ms`);
				console.log(`   Avg Rows Read: ${insight.avgRowsRead.toFixed(1)}`);
				console.log(
					`   Avg Rows Written: ${insight.avgRowsWritten.toFixed(1)}`,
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
	if (!options.projectId) {
		console.error("Error: --project is required for listing databases");
		console.error("");
		console.error("Usage: ploy api db list --project <project-id>");
		process.exit(1);
	}

	try {
		const databases = await api.get<Database[]>("/databases", {
			projectId: options.projectId,
			limit: options.limit || 20,
		});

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
			const id = db.id.substring(0, Math.min(24, db.id.length));
			const name = db.name
				.substring(0, Math.min(23, db.name.length))
				.padEnd(25);
			const region = (db.region || "-").padEnd(15);
			const created = new Date(db.createdAt).toLocaleDateString();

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

function formatBytes(bytes: number): string {
	if (bytes === 0) {
		return "0 B";
	}
	const bytesPerUnit = 1024;
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	// Use Math.max to avoid negative index from edge cases
	const unitIndex = Math.max(
		0,
		Math.floor(Math.log(bytes) / Math.log(bytesPerUnit)),
	);
	const value = bytes / Math.pow(bytesPerUnit, unitIndex);
	return parseFloat(value.toFixed(2)) + " " + sizes[unitIndex];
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
