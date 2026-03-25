import {
	HeadContent,
	Link,
	Outlet,
	Scripts,
	createRootRoute,
} from "@tanstack/react-router";

import appCss from "~/styles/app.css?url";

import type { ReactNode } from "react";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{
				content: "width=device-width, initial-scale=1",
				name: "viewport",
			},
			{
				title: "TanStack Start Prerender Example",
			},
		],
		links: [{ rel: "stylesheet", href: appCss }],
	}),
	notFoundComponent: NotFound,
	shellComponent: RootDocument,
	component: RootLayout,
});

function RootDocument({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				{children}
				<Scripts />
			</body>
		</html>
	);
}

function RootLayout() {
	return (
		<div className="page-shell">
			<header className="hero">
				<p className="eyebrow">Ploy TanStack Start Example</p>
				<h1>Prerendered TanStack Start on Cloudflare</h1>
				<p className="lede">
					This example verifies that Ploy can build and serve a TanStack Start
					app with prerendered routes and Worker-backed server handlers.
				</p>
				<nav className="nav">
					<Link
						activeProps={{ className: "nav-link nav-link-active" }}
						activeOptions={{ exact: true }}
						className="nav-link"
						to="/"
					>
						Overview
					</Link>
					<Link
						activeProps={{ className: "nav-link nav-link-active" }}
						className="nav-link"
						to="/about"
					>
						About
					</Link>
					<a className="nav-link" href="/api/hello">
						API
					</a>
				</nav>
			</header>

			<main className="content">
				<Outlet />
			</main>
		</div>
	);
}

function NotFound() {
	return (
		<section className="panel">
			<p className="eyebrow">404</p>
			<h2>Route not found</h2>
			<p>The TanStack Start worker handled the miss correctly.</p>
		</section>
	);
}
