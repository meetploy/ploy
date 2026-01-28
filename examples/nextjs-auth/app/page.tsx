"use client";

import { useAuth } from "@meetploy/auth-react";
import Link from "next/link";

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
			style={{ verticalAlign: "middle" }}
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
			style={{ verticalAlign: "middle" }}
		>
			<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
		</svg>
	);
}

export default function HomePage() {
	const { user, isLoading, signOut } = useAuth();

	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<header
				style={{
					display: "flex",
					justifyContent: "space-between",
					alignItems: "center",
					marginBottom: "2rem",
					paddingBottom: "1rem",
					borderBottom: "1px solid var(--card-border)",
				}}
			>
				<h1 style={{ margin: 0 }}>Next.js Auth Example</h1>
				<nav style={{ display: "flex", gap: "1rem" }}>
					<a
						href="https://meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
						style={{
							display: "flex",
							alignItems: "center",
							gap: "0.5rem",
							color: "var(--foreground)",
						}}
					>
						<GlobeIcon />
						Ploy
					</a>
					<a
						href="https://docs.meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
						style={{
							display: "flex",
							alignItems: "center",
							gap: "0.5rem",
							color: "var(--foreground)",
						}}
					>
						<BookIcon />
						Docs
					</a>
				</nav>
			</header>

			<p style={{ marginBottom: "1.5rem" }}>
				This example demonstrates using Ploy Auth with the{" "}
				<code>@meetploy/auth-react</code> package in Next.js.
			</p>

			<div
				style={{
					background: "var(--card)",
					border: "1px solid var(--card-border)",
					borderRadius: "8px",
					padding: "1.5rem",
					marginBottom: "2rem",
				}}
			>
				<h2 style={{ marginBottom: "1rem" }}>Auth Status</h2>
				{isLoading ? (
					<p style={{ color: "var(--muted)" }}>Loading...</p>
				) : user ? (
					<div>
						<p style={{ marginBottom: "0.5rem" }}>
							<strong>Signed in as:</strong> {user.email}
						</p>
						{typeof user.metadata?.name === "string" && (
							<p style={{ marginBottom: "0.5rem" }}>
								<strong>Name:</strong> {user.metadata.name}
							</p>
						)}
						<p style={{ marginBottom: "1rem", color: "var(--muted)" }}>
							<strong>User ID:</strong> {user.id}
						</p>
						<div style={{ display: "flex", gap: "1rem" }}>
							<Link
								href="/dashboard"
								style={{
									display: "inline-block",
									padding: "0.5rem 1rem",
									background: "var(--primary)",
									color: "white",
									borderRadius: "4px",
									textDecoration: "none",
								}}
							>
								Go to Dashboard
							</Link>
							<button
								onClick={signOut}
								style={{
									padding: "0.5rem 1rem",
									background: "transparent",
									border: "1px solid var(--card-border)",
									borderRadius: "4px",
									cursor: "pointer",
									color: "var(--foreground)",
								}}
							>
								Sign Out
							</button>
						</div>
					</div>
				) : (
					<div>
						<p style={{ marginBottom: "1rem" }}>You are not signed in.</p>
						<div style={{ display: "flex", gap: "1rem" }}>
							<Link
								href="/login"
								style={{
									display: "inline-block",
									padding: "0.5rem 1rem",
									background: "var(--primary)",
									color: "white",
									borderRadius: "4px",
									textDecoration: "none",
								}}
							>
								Sign In
							</Link>
							<Link
								href="/signup"
								style={{
									display: "inline-block",
									padding: "0.5rem 1rem",
									background: "transparent",
									border: "1px solid var(--card-border)",
									borderRadius: "4px",
									color: "var(--foreground)",
									textDecoration: "none",
								}}
							>
								Create Account
							</Link>
						</div>
					</div>
				)}
			</div>

			<h2 style={{ marginBottom: "1rem" }}>Features</h2>
			<ul style={{ marginLeft: "1.5rem", marginBottom: "2rem" }}>
				<li style={{ marginBottom: "0.5rem" }}>
					Pre-built sign in and sign up forms
				</li>
				<li style={{ marginBottom: "0.5rem" }}>
					AuthProvider context for auth state
				</li>
				<li style={{ marginBottom: "0.5rem" }}>
					useAuth hook for accessing user data
				</li>
				<li style={{ marginBottom: "0.5rem" }}>
					Protected routes with authentication
				</li>
				<li style={{ marginBottom: "0.5rem" }}>
					Server-side auth verification
				</li>
			</ul>

			<h2 style={{ marginBottom: "1rem" }}>Pages</h2>
			<ul style={{ marginLeft: "1.5rem" }}>
				<li style={{ marginBottom: "0.5rem" }}>
					<Link href="/login">/login</Link> - Sign in form
				</li>
				<li style={{ marginBottom: "0.5rem" }}>
					<Link href="/signup">/signup</Link> - Sign up form
				</li>
				<li style={{ marginBottom: "0.5rem" }}>
					<Link href="/dashboard">/dashboard</Link> - Protected page
				</li>
			</ul>

			<footer
				style={{
					marginTop: "3rem",
					paddingTop: "1rem",
					borderTop: "1px solid var(--card-border)",
					textAlign: "center",
					color: "var(--muted)",
					fontSize: "0.875rem",
				}}
			>
				<p>
					Built with{" "}
					<a
						href="https://meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
					>
						Ploy
					</a>{" "}
					&middot;{" "}
					<a
						href="https://docs.meetploy.com"
						target="_blank"
						rel="noopener noreferrer"
					>
						Documentation
					</a>
				</p>
			</footer>
		</main>
	);
}
