"use client";

import { useAuth } from "@meetploy/auth-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export default function DashboardPage() {
	const { user, isLoading, accessToken, signOut } = useAuth();
	const router = useRouter();
	const [protectedData, setProtectedData] = useState<string | null>(null);
	const [apiError, setApiError] = useState<string | null>(null);
	const [apiLoading, setApiLoading] = useState(false);

	useEffect(() => {
		if (!isLoading && !user) {
			router.push("/login");
		}
	}, [user, isLoading, router]);

	const fetchProtectedData = async () => {
		if (!accessToken) return;

		setApiLoading(true);
		setApiError(null);

		try {
			const response = await fetch("/api/protected", {
				headers: {
					Authorization: `Bearer ${accessToken}`,
				},
			});

			if (!response.ok) {
				throw new Error(`API returned ${response.status}`);
			}

			const data = await response.json();
			setProtectedData(JSON.stringify(data, null, 2));
		} catch (err) {
			setApiError(err instanceof Error ? err.message : "Request failed");
		} finally {
			setApiLoading(false);
		}
	};

	if (isLoading) {
		return (
			<div style={{ padding: "2rem", textAlign: "center" }}>
				<p>Loading...</p>
			</div>
		);
	}

	if (!user) {
		return null;
	}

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
				<h1 style={{ margin: 0 }}>Dashboard</h1>
				<nav style={{ display: "flex", gap: "1rem", alignItems: "center" }}>
					<Link href="/" style={{ color: "var(--foreground)" }}>
						Home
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
				</nav>
			</header>

			<div
				style={{
					background: "var(--card)",
					border: "1px solid var(--card-border)",
					borderRadius: "8px",
					padding: "1.5rem",
					marginBottom: "2rem",
				}}
			>
				<h2 style={{ marginBottom: "1rem" }}>User Profile</h2>
				<dl style={{ margin: 0 }}>
					<dt style={{ fontWeight: "bold", marginBottom: "0.25rem" }}>Email</dt>
					<dd style={{ marginBottom: "1rem", marginLeft: 0 }}>{user.email}</dd>

					{user.metadata?.name && (
						<>
							<dt style={{ fontWeight: "bold", marginBottom: "0.25rem" }}>
								Name
							</dt>
							<dd style={{ marginBottom: "1rem", marginLeft: 0 }}>
								{user.metadata.name as string}
							</dd>
						</>
					)}

					<dt style={{ fontWeight: "bold", marginBottom: "0.25rem" }}>
						User ID
					</dt>
					<dd style={{ marginBottom: "1rem", marginLeft: 0 }}>
						<code style={{ fontSize: "0.875rem" }}>{user.id}</code>
					</dd>

					<dt style={{ fontWeight: "bold", marginBottom: "0.25rem" }}>
						Email Verified
					</dt>
					<dd style={{ marginBottom: "1rem", marginLeft: 0 }}>
						{user.emailVerified ? "Yes" : "No"}
					</dd>

					<dt style={{ fontWeight: "bold", marginBottom: "0.25rem" }}>
						Created At
					</dt>
					<dd style={{ marginLeft: 0 }}>
						{new Date(user.createdAt).toLocaleString()}
					</dd>
				</dl>
			</div>

			<div
				style={{
					background: "var(--card)",
					border: "1px solid var(--card-border)",
					borderRadius: "8px",
					padding: "1.5rem",
				}}
			>
				<h2 style={{ marginBottom: "1rem" }}>Protected API</h2>
				<p style={{ marginBottom: "1rem", color: "var(--muted)" }}>
					Test the protected API endpoint that verifies your auth token
					server-side.
				</p>
				<button
					onClick={fetchProtectedData}
					disabled={apiLoading}
					style={{
						padding: "0.5rem 1rem",
						background: "var(--primary)",
						color: "white",
						border: "none",
						borderRadius: "4px",
						cursor: apiLoading ? "not-allowed" : "pointer",
						opacity: apiLoading ? 0.7 : 1,
					}}
				>
					{apiLoading ? "Loading..." : "Fetch Protected Data"}
				</button>

				{apiError && (
					<div className="error-message" style={{ marginTop: "1rem" }}>
						{apiError}
					</div>
				)}

				{protectedData && (
					<pre
						style={{
							marginTop: "1rem",
							padding: "1rem",
							background: "var(--background)",
							borderRadius: "4px",
							overflow: "auto",
							fontSize: "0.875rem",
						}}
					>
						{protectedData}
					</pre>
				)}
			</div>
		</main>
	);
}
