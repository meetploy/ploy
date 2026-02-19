export default function HomePage() {
	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<h1>Next.js Sentry Example</h1>
			<p style={{ marginTop: "1rem", color: "var(--muted)" }}>
				This example demonstrates using <code>@sentry/nextjs</code> with
				Ploy&apos;s Cloudflare Workers deployment.
			</p>

			<section
				style={{
					marginTop: "2rem",
					padding: "1rem",
					background: "var(--card)",
					borderRadius: "8px",
					border: "1px solid var(--card-border)",
				}}
			>
				<h2>Sentry Integration</h2>
				<p style={{ marginTop: "0.5rem" }}>
					Sentry is configured via <code>withSentryConfig</code> in{" "}
					<code>next.config.mjs</code>, with client/server/edge config files and
					the <code>instrumentation.ts</code> hook.
				</p>
			</section>

			<section
				style={{
					marginTop: "1.5rem",
					padding: "1rem",
					background: "var(--card)",
					borderRadius: "8px",
					border: "1px solid var(--card-border)",
				}}
			>
				<h2>Test Error Reporting</h2>
				<p style={{ marginTop: "0.5rem" }}>
					Visit <a href="/api/sentry-test">/api/sentry-test</a> to trigger a
					test error that Sentry will capture.
				</p>
			</section>
		</main>
	);
}
