import { getPloyContext } from "@meetploy/start/nextjs";

import { InteractiveDemo } from "./interactive-demo";

import type { D1Database } from "@meetploy/types";

interface User {
	id: number;
	name: string;
	email: string;
	created_at: string;
}

export const dynamic = "force-dynamic";

export default async function HomePage() {
	const { env } = getPloyContext<{ DB: D1Database }>();

	let users: User[] = [];
	let error: string | null = null;

	try {
		const result = await env.DB.prepare("SELECT * FROM users").all<User>();
		users = result.results;
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	}

	return (
		<main style={{ padding: "2rem", fontFamily: "system-ui, sans-serif" }}>
			<h1>Next.js DB Example</h1>
			<p>
				This example demonstrates using <code>getPloyContext()</code> to access
				database bindings in Next.js.
			</p>

			<h2>Users from Database (SSR)</h2>
			{error ? (
				<div
					style={{
						background: "#fff3cd",
						border: "1px solid #ffc107",
						padding: "1rem",
						borderRadius: "4px",
						marginBottom: "1rem",
					}}
				>
					<p style={{ margin: 0, color: "#856404" }}>
						<strong>Note:</strong> {error}
					</p>
					<p style={{ margin: "0.5rem 0 0 0", color: "#856404" }}>
						Use the &quot;Initialize DB&quot; button below to create the table.
					</p>
				</div>
			) : (
				<>
					<p style={{ color: "#666", fontSize: "0.9rem" }}>
						This data was loaded on the server at{" "}
						{new Date().toLocaleTimeString()}
					</p>
					<pre
						style={{
							background: "#f5f5f5",
							padding: "1rem",
							borderRadius: "4px",
							overflow: "auto",
							marginBottom: "1rem",
						}}
					>
						{JSON.stringify({ users, count: users.length }, null, 2)}
					</pre>
				</>
			)}

			<h2>API Endpoints</h2>
			<InteractiveDemo />
		</main>
	);
}
