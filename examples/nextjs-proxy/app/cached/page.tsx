export default function CachedPage() {
	return (
		<main>
			<h1>Build-time cached page</h1>
			<p>Built at {new Date().toISOString()}</p>
			<p>Built at {new Date().toISOString()}</p>
		</main>
	);
}
