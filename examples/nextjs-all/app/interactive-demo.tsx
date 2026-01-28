"use client";

import { useState } from "react";

function generateRandomUser() {
	const names = ["Alice", "Bob", "Charlie", "Diana", "Eve", "Frank"];
	const name = names[Math.floor(Math.random() * names.length)];
	const suffix = Math.random().toString(36).substring(7);
	return {
		name: `${name} ${suffix}`,
		email: `${name.toLowerCase()}.${suffix}@example.com`,
	};
}

function CodeBlock({ code }: { code: string }) {
	return (
		<pre
			style={{
				background: "var(--code-bg)",
				color: "var(--code-text)",
				padding: "0.75rem",
				borderRadius: "4px",
				fontSize: "0.85rem",
				overflow: "auto",
			}}
		>
			<code>{code}</code>
		</pre>
	);
}

function EndpointCard({
	title,
	curl,
	onTrigger,
	loading,
	result,
}: {
	title: string;
	curl: string;
	onTrigger: () => void;
	loading: boolean;
	result?: string;
}) {
	return (
		<div
			style={{
				border: "1px solid var(--card-border)",
				borderRadius: "8px",
				padding: "1rem",
				marginBottom: "1rem",
			}}
		>
			<h3 style={{ margin: "0 0 0.5rem 0" }}>{title}</h3>
			<CodeBlock code={curl} />
			<button
				onClick={onTrigger}
				disabled={loading}
				style={{
					marginTop: "0.5rem",
					padding: "0.5rem 1rem",
					cursor: loading ? "wait" : "pointer",
					background: "var(--primary)",
					color: "white",
					border: "none",
					borderRadius: "4px",
				}}
			>
				{loading ? "Loading..." : "Trigger"}
			</button>
			{result && (
				<pre
					style={{
						marginTop: "0.5rem",
						background: "var(--card)",
						padding: "0.5rem",
						borderRadius: "4px",
						fontSize: "0.85rem",
					}}
				>
					{result}
				</pre>
			)}
		</div>
	);
}

export function InteractiveDemo() {
	const [loading, setLoading] = useState<Record<string, boolean>>({});
	const [results, setResults] = useState<Record<string, string>>({});

	const initDb = async () => {
		setLoading((prev) => ({ ...prev, init: true }));
		try {
			const res = await fetch("/api/init");
			const data = await res.json();
			setResults((prev) => ({ ...prev, init: JSON.stringify(data, null, 2) }));
		} catch (e) {
			setResults((prev) => ({ ...prev, init: String(e) }));
		}
		setLoading((prev) => ({ ...prev, init: false }));
	};

	const fetchUsers = async () => {
		setLoading((prev) => ({ ...prev, users: true }));
		try {
			const res = await fetch("/api/users");
			const data = await res.json();
			setResults((prev) => ({ ...prev, users: JSON.stringify(data, null, 2) }));
		} catch (e) {
			setResults((prev) => ({ ...prev, users: String(e) }));
		}
		setLoading((prev) => ({ ...prev, users: false }));
	};

	const createUser = async () => {
		setLoading((prev) => ({ ...prev, create: true }));
		try {
			const user = generateRandomUser();
			const res = await fetch("/api/users", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(user),
			});
			const data = await res.json();
			setResults((prev) => ({
				...prev,
				create: `Created: ${user.name} <${user.email}>\n${JSON.stringify(data, null, 2)}`,
			}));
		} catch (e) {
			setResults((prev) => ({ ...prev, create: String(e) }));
		}
		setLoading((prev) => ({ ...prev, create: false }));
	};

	const sendQueueMessage = async () => {
		setLoading((prev) => ({ ...prev, queue: true }));
		try {
			const res = await fetch("/api/queue");
			const data = await res.json();
			setResults((prev) => ({ ...prev, queue: JSON.stringify(data, null, 2) }));
		} catch (e) {
			setResults((prev) => ({ ...prev, queue: String(e) }));
		}
		setLoading((prev) => ({ ...prev, queue: false }));
	};

	const triggerWorkflow = async () => {
		setLoading((prev) => ({ ...prev, workflow: true }));
		try {
			const res = await fetch("/api/workflow");
			const data = await res.json();
			setResults((prev) => ({
				...prev,
				workflow: JSON.stringify(data, null, 2),
			}));
		} catch (e) {
			setResults((prev) => ({ ...prev, workflow: String(e) }));
		}
		setLoading((prev) => ({ ...prev, workflow: false }));
	};

	return (
		<>
			<h3>Database</h3>
			<EndpointCard
				title="GET /api/init - Initialize the database"
				curl="curl http://localhost:3000/api/init"
				onTrigger={initDb}
				loading={loading.init ?? false}
				result={results.init}
			/>

			<EndpointCard
				title="GET /api/users - List all users"
				curl="curl http://localhost:3000/api/users"
				onTrigger={fetchUsers}
				loading={loading.users ?? false}
				result={results.users}
			/>

			<EndpointCard
				title="POST /api/users - Create a random user"
				curl={`curl -X POST http://localhost:3000/api/users \\
  -H "Content-Type: application/json" \\
  -d '{"name":"Test User","email":"test@example.com"}'`}
				onTrigger={createUser}
				loading={loading.create ?? false}
				result={results.create}
			/>

			<h3>Queue</h3>
			<EndpointCard
				title="GET /api/queue - Send a message to the queue"
				curl="curl http://localhost:3000/api/queue"
				onTrigger={sendQueueMessage}
				loading={loading.queue ?? false}
				result={results.queue}
			/>

			<h3>Workflow</h3>
			<EndpointCard
				title="GET /api/workflow - Trigger a workflow"
				curl="curl http://localhost:3000/api/workflow"
				onTrigger={triggerWorkflow}
				loading={loading.workflow ?? false}
				result={results.workflow}
			/>

			<p
				style={{ marginTop: "1rem", color: "var(--muted)", fontSize: "0.9rem" }}
			>
				<strong>Tip:</strong> Refresh the page after creating users to see them
				in the SSR section above.
			</p>
		</>
	);
}
