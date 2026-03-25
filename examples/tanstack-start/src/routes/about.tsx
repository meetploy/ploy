import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/about")({
	component: AboutPage,
});

function AboutPage() {
	return (
		<section className="panel">
			<p className="eyebrow">Prerendered Route</p>
			<h2>About page rendered at build time</h2>
			<p>
				TanStack Start writes this route to static HTML while keeping the app on
				the Cloudflare Worker runtime for request handling.
			</p>
		</section>
	);
}
