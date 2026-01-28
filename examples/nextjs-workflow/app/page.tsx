export default function HomePage() {
	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<h1>Next.js Workflow Example</h1>
			<p style={{ marginBottom: "1.5rem" }}>
				This example demonstrates using <code>getPloyContext()</code> to access
				workflow bindings in Next.js.
			</p>

			<h2>API Endpoints</h2>
			<ul>
				<li>
					<code>GET /api/workflow</code> - Trigger a workflow with default
					values
				</li>
				<li>
					<code>GET /api/workflow?executionId=xxx</code> - Get workflow status
				</li>
				<li>
					<code>POST /api/workflow</code> - Trigger a workflow with custom
					values
				</li>
			</ul>
		</main>
	);
}
