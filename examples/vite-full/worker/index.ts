interface UserRow {
	id: number;
	name: string;
	email: string;
	created_at: string;
}

interface WorkerEnv {
	DB?: Database;
	ASSETS?: {
		fetch: (
			input: Request | URL | string,
			init?: RequestInit,
		) => Promise<Response>;
	};
}

function createDevDatabase(databaseId: string, apiUrl: string): Database {
	return {
		async dump(): Promise<ArrayBuffer> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "dump",
				}),
			});
			if (!response.ok) {
				throw new Error(`DB dump failed: ${await response.text()}`);
			}
			return await response.arrayBuffer();
		},
		prepare(query: string): DBPreparedStatement {
			let boundParams: unknown[] = [];
			const statement: DBPreparedStatement = {
				bind(...values: unknown[]) {
					boundParams = values;
					return statement;
				},
				async run<T = unknown>(): Promise<DBResult<T>> {
					const response = await fetch(`${apiUrl}/db`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							databaseId,
							method: "prepare",
							query,
							params: boundParams,
						}),
					});
					if (!response.ok) {
						throw new Error(`DB query failed: ${await response.text()}`);
					}
					return await response.json();
				},
				async all<T = unknown>(): Promise<DBResult<T>> {
					return await statement.run<T>();
				},
				async first<T = unknown>(columnName?: string): Promise<T | null> {
					const result = await statement.run<Record<string, unknown>>();
					if (result.results.length === 0) {
						return null;
					}
					const firstRow = result.results[0];
					if (columnName) {
						return (firstRow[columnName] as T) ?? null;
					}
					return firstRow as T;
				},
				async raw<T = unknown>(): Promise<T[][]> {
					const result = await statement.run<Record<string, unknown>>();
					if (result.results.length === 0) {
						return [];
					}
					const keys = Object.keys(result.results[0]);
					return result.results.map((row) =>
						keys.map((key) => row[key]),
					) as T[][];
				},
			};
			return statement;
		},
		async exec(query: string): Promise<DBResult> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "exec",
					query,
				}),
			});
			if (!response.ok) {
				throw new Error(`DB exec failed: ${await response.text()}`);
			}
			return await response.json();
		},
		async batch<T = unknown>(
			statements: DBPreparedStatement[],
		): Promise<DBResult<T>[]> {
			const response = await fetch(`${apiUrl}/db`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					databaseId,
					method: "batch",
					statements,
				}),
			});
			if (!response.ok) {
				throw new Error(`DB batch failed: ${await response.text()}`);
			}
			return await response.json();
		},
	};
}

function getDatabase(env: WorkerEnv): Database {
	if (env.DB) {
		return env.DB;
	}

	const mockServerUrl = __PLOY_MOCK_SERVER_URL__;
	if (mockServerUrl) {
		return createDevDatabase("default", mockServerUrl);
	}

	throw new Error("DB binding not available");
}

async function ensureUsersTable(database: Database) {
	await database.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			email TEXT UNIQUE NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		)
	`);
}

function createTestIdentity() {
	const seed = crypto.randomUUID().slice(0, 8);
	return {
		name: `Ploy Test User ${seed}`,
		email: `vite-worker-${seed}@example.com`,
	};
}

export default {
	async fetch(request: Request, env: WorkerEnv): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/api/hello") {
			return Response.json({
				message: "hello from worker",
				pathname: url.pathname,
				capabilities: ["static assets", "worker routes", "ploy db binding"],
			});
		}

		if (url.pathname === "/api/users/test" && request.method === "POST") {
			const database = getDatabase(env);
			await ensureUsersTable(database);

			const identity = createTestIdentity();
			const insertResult = await database
				.prepare("INSERT INTO users (name, email) VALUES (?, ?)")
				.bind(identity.name, identity.email)
				.run();
			const user = await database
				.prepare(
					"SELECT id, name, email, created_at FROM users WHERE rowid = last_insert_rowid()",
				)
				.first<UserRow>();
			const countResult = await database
				.prepare("SELECT COUNT(*) AS count FROM users")
				.first<{ count: number }>();

			return Response.json({
				success: insertResult.success,
				user: user ?? null,
				count: countResult?.count ?? 0,
			});
		}

		if (url.pathname === "/api/users/latest") {
			const database = getDatabase(env);
			await ensureUsersTable(database);

			const user = await database
				.prepare(
					"SELECT id, name, email, created_at FROM users ORDER BY id DESC LIMIT 1",
				)
				.first<UserRow>();
			const countResult = await database
				.prepare("SELECT COUNT(*) AS count FROM users")
				.first<{ count: number }>();

			return Response.json({
				success: true,
				user: user ?? null,
				count: countResult?.count ?? 0,
			});
		}

		if (url.pathname === "/api/docs-via-assets") {
			if (!env.ASSETS) {
				return Response.json(
					{
						error: "ASSETS binding not available",
					},
					{
						status: 500,
					},
				);
			}

			const assetResponse = await env.ASSETS.fetch(
				new URL("/docs/", request.url),
			);
			return new Response(await assetResponse.text(), {
				status: assetResponse.status,
				headers: {
					"Content-Type":
						assetResponse.headers.get("Content-Type") ?? "text/html",
				},
			});
		}

		return Response.json(
			{
				error: "Not Found",
				pathname: url.pathname,
			},
			{
				status: 404,
			},
		);
	},
} satisfies Ploy;
