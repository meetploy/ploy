function GlobeIcon() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<circle cx="12" cy="12" r="10" />
			<path d="M2 12h20" />
			<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
		</svg>
	);
}

function BookIcon() {
	return (
		<svg
			width="16"
			height="16"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
		</svg>
	);
}

export default function Home() {
	return (
		<main className="container">
			<h1>Welcome to your Next.js App</h1>
			<p>
				Get started by editing <code>app/page.tsx</code>
			</p>

			<nav className="nav">
				<a
					href="https://meetploy.com"
					target="_blank"
					rel="noopener noreferrer"
					className="nav-link"
				>
					<GlobeIcon />
					Ploy
				</a>
				<a
					href="https://docs.meetploy.com"
					target="_blank"
					rel="noopener noreferrer"
					className="nav-link"
				>
					<BookIcon />
					Docs
				</a>
			</nav>

			<footer>
				Built with{" "}
				<a
					href="https://meetploy.com"
					target="_blank"
					rel="noopener noreferrer"
				>
					Ploy
				</a>
			</footer>
		</main>
	);
}
