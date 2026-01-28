import { getPloyContext } from "@meetploy/nextjs";

import { InteractiveDemo } from "./interactive-demo";

interface User {
	id: number;
	name: string;
	email: string;
	created_at: string;
}

export const dynamic = "force-dynamic";

function GlobeIcon() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			style={{ verticalAlign: "middle" }}
		>
			<circle cx="12" cy="12" r="10" />
			<path d="M2 12h20" />
			<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
		</svg>
	);
}

function BookIcon() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			style={{ verticalAlign: "middle" }}
		>
			<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
		</svg>
	);
}

export default async function HomePage() {
	const { env } = getPloyContext();

	let users: User[] = [];
	let error: string | null = null;

	try {
		const result = await env.DB.prepare("SELECT * FROM users").all<User>();
		users = result.results;
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	}

	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<header
				style={{
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					marginBottom: "2rem",
					paddingBottom: "1rem",
					borderBottom: "1px solid var(--card-border)",
				}}
			>
				<h1 style={{ margin: 0 }}>Next.js All Features Example</h1>
				<nav style={{ display: "flex", gap: "1rem" }}>
					<a
						href="https://meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
						style={{
							display: "flex",
							alignItems: "center",
							gap: "0.5rem",
							color: "var(--foreground)",
						}}
					>
						<GlobeIcon />
						Ploy
					</a>
					<a
						href="https://docs.meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
						style={{
							display: "flex",
							alignItems: "center",
							gap: "0.5rem",
							color: "var(--foreground)",
						}}
					>
						<BookIcon />
						Docs
					</a>
				</nav>
			</header>

			<p style={{ marginBottom: "1.5rem" }}>
				This example demonstrates using <code>getPloyContext()</code> to access
				all Ploy bindings (DB, Queue, Workflow) in Next.js.
			</p>

			<h2>Users from Database (SSR)</h2>
			{error ? (
				<div
					style={{
						background: "var(--warning-bg)",
						border: "1px solid var(--warning-border)",
						padding: "1rem",
						borderRadius: "4px",
						marginBottom: "1rem",
					}}
				>
					<p style={{ margin: 0, color: "var(--warning-text)" }}>
						<strong>Note:</strong> {error}
					</p>
					<p style={{ margin: "0.5rem 0 0 0", color: "var(--warning-text)" }}>
						Use the &quot;Initialize DB&quot; button below to create the table.
					</p>
				</div>
			) : (
				<>
					<p style={{ color: "var(--muted)", fontSize: "0.9rem" }}>
						This data was loaded on the server at{" "}
						{new Date().toLocaleTimeString()}
					</p>
					<pre
						style={{
							background: "var(--card)",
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

			<footer
				style={{
					marginTop: "3rem",
					paddingTop: "1rem",
					borderTop: "1px solid var(--card-border)",
					textAlign: "center",
					color: "var(--muted)",
					fontSize: "0.875rem",
				}}
			>
				<p>
					Built with{" "}
					<a
						href="https://meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
					>
						Ploy
					</a>{" "}
					&middot;{" "}
					<a
						href="https://docs.meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
					>
						Documentation
					</a>
				</p>
			</footer>
		</main>
	);
}
