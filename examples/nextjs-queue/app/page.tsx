export default function HomePage() {
	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<h1>Next.js Queue Example</h1>
			<p style={{ marginBottom: "1.5rem" }}>
				This example demonstrates using <code>getPloyContext()</code> to access
				queue bindings in Next.js.
			</p>

			<h2>API Endpoints</h2>
			<ul>
				<li>
					<code>GET /api/queue</code> - Send a test message to the queue
				</li>
				<li>
					<code>POST /api/queue</code> - Send a custom message to the queue
				</li>
			</ul>
		</main>
	);
}
