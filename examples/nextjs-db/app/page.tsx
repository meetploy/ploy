import { getPloyContext } from "@meetploy/start/nextjs";

import type { D1Database } from "@meetploy/types";

interface User {
	id: number;
	name: string;
	email: string;
}

export const dynamic = "force-dynamic";

export default async function HomePage() {
	const { env } = getPloyContext<{ DB: D1Database }>();

	// Query all users from the database
	let users: User[] = [];
	let error: string | null = null;

	try {
		const result = await env.DB.prepare("SELECT * FROM users").all<User>();
		users = result.results;
	} catch (e) {
		// Table might not exist yet
		error = e instanceof Error ? e.message : String(e);
	}

	return (
		<main style={{ padding: "2rem", fontFamily: "system-ui, sans-serif" }}>
			<h1>Next.js DB Example</h1>
			<p>
				This example demonstrates using <code>getPloyContext()</code> to access
				database bindings in Next.js.
			</p>

			<h2>API Endpoints</h2>
			<ul>
				<li>
					<a href="/api/init">GET /api/init</a> - Initialize the database
				</li>
				<li>
					<a href="/api/users">GET /api/users</a> - List all users (JSON)
				</li>
				<li>POST /api/users - Create a new user</li>
			</ul>

			<h2>Users from Database</h2>
			{error ? (
				<p style={{ color: "orange" }}>
					Note: {error}. <a href="/api/init">Initialize the database first</a>.
				</p>
			) : users.length === 0 ? (
				<p>No users found. Create one via POST /api/users</p>
			) : (
				<ul>
					{users.map((user) => (
						<li key={user.id}>
							{user.name} ({user.email})
						</li>
					))}
				</ul>
			)}
		</main>
	);
}
