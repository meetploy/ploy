import Link from "next/link";

import { UserProfile } from "@meetploy/auth-react";
import { protect } from "@meetploy/nextjs/auth";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
	// Redirects to the hosted sign-in page when nobody is signed in.
	await protect({ returnTo: "/account" });

	return (
		<main style={{ padding: "2rem", maxWidth: "800px", margin: "0 auto" }}>
			<p style={{ marginBottom: "1.5rem" }}>
				<Link href="/dashboard" style={{ color: "var(--foreground)" }}>
					← Dashboard
				</Link>
			</p>
			<UserProfile afterSignOutUrl="/" />
		</main>
	);
}
