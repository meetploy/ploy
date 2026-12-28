export function TimeView({ title, window }: { title: string; window: number }) {
	return (
		<main>
			<h1>{title}</h1>
			<p>
				Revalidates every <span id="window">{window}</span> seconds.
			</p>
			<p>
				Nonce: <span id="nonce">{crypto.randomUUID()}</span>
			</p>
			<p>
				Rendered at <span id="rendered-at">{new Date().toISOString()}</span>
			</p>
		</main>
	);
}
