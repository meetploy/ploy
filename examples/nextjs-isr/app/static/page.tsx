// The control page: no revalidation, rendered once at build time.
export default function StaticPage() {
	return (
		<main>
			<h1>Static</h1>
			<p>
				Nonce: <span id="nonce">{crypto.randomUUID()}</span>
			</p>
		</main>
	);
}
