/**
 * Database subcommand for API
 */

import { createInterface } from "node:readline/promises";

import { Command, Option } from "commander";

import { ApiClientError, getApiClient } from "@/lib/api-client.js";
import { parseIntStrict } from "@/lib/cli.js";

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

function truncateQuery(query: string, maxLength: number): string {
	const normalized = query.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) {
		return normalized;
	}
	return normalized.substring(0, maxLength - 3) + "...";
}
