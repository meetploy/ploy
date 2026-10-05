export const dynamic = "force-dynamic";

export default function Home() {
	return (
		<main>
			<h1>Next.js Cron Example</h1>
			<p>
				This app pairs a Next.js frontend with a Ploy worker entry at
				<code> worker/index.ts</code>. The worker exports a
				<code> scheduled</code> handler that records every cron tick in the
				database.
			</p>
			<p>
				Recorded ticks are available at <code>/api/ticks</code>.
			</p>
		</main>
	);
}
