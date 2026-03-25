interface UserRow {
	id: number;
	name: string;
	email: string;
	created_at: string;
}

async function ensureUsersTable(database: Database) {
	await database.exec(
		[
			"CREATE TABLE IF NOT EXISTS users (",
			"id INTEGER PRIMARY KEY AUTOINCREMENT,",
			"name TEXT NOT NULL,",
			"email TEXT UNIQUE NOT NULL,",
			"created_at DATETIME DEFAULT CURRENT_TIMESTAMP",
			")",
		].join(" "),
	);
}

function createTestIdentity() {
	const seed = crypto.randomUUID().slice(0, 8);
	return {
		name: `Ploy Test User ${seed}`,
		email: `vite-worker-${seed}@example.com`,
	};
}

export default {
	async fetch(request: Request, env: PloyEnv): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/api/hello") {
			return Response.json({
				message: "hello from worker",
				pathname: url.pathname,
				capabilities: ["static assets", "worker routes", "ploy db binding"],
			});
		}

		if (url.pathname === "/api/users/test" && request.method === "POST") {
			await ensureUsersTable(env.DB);

			const identity = createTestIdentity();
			const insertResult = await env.DB.prepare(
				"INSERT INTO users (name, email) VALUES (?, ?)",
			)
				.bind(identity.name, identity.email)
				.run();
			const user = await env.DB.prepare(
				"SELECT id, name, email, created_at FROM users WHERE rowid = last_insert_rowid()",
			).first<UserRow>();
			const countResult = await env.DB.prepare(
				"SELECT COUNT(*) AS count FROM users",
			).first<{ count: number }>();

			return Response.json({
				success: insertResult.success,
				user: user ?? null,
				count: countResult?.count ?? 0,
			});
		}

		if (url.pathname === "/api/users/latest") {
			await ensureUsersTable(env.DB);

			const user = await env.DB.prepare(
				"SELECT id, name, email, created_at FROM users ORDER BY id DESC LIMIT 1",
			).first<UserRow>();
			const countResult = await env.DB.prepare(
				"SELECT COUNT(*) AS count FROM users",
			).first<{ count: number }>();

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
