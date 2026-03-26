import { Link, createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
	component: HomePage,
});

function HomePage() {
	return (
		<section className="grid">
			<article className="panel">
				<p className="eyebrow">Prerendered Route</p>
				<h2>Overview page rendered at build time</h2>
				<p>
					The home page is prerendered into a static HTML file during{" "}
					<code>vite build</code>.
				</p>
			</article>

			<article className="panel">
				<p className="eyebrow">Verification Targets</p>
				<ul className="checklist">
					<li>Home HTML exists under the Cloudflare client output.</li>
					<li>About HTML is emitted as a second prerendered route.</li>
					<li>
						<Link to="/about">About page</Link> is discoverable at runtime.
					</li>
					<li>
						<a href="/api/hello">API route</a> still executes through the
						worker.
					</li>
				</ul>
			</article>
		</section>
	);
}
