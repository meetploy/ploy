import Link from "next/link";

import { protect } from "@meetploy/nextjs/auth";

import { SignOutButton } from "../sign-out-button";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
	// Sends signed-out visitors to the hosted sign-in page and back here.
	const user = await protect({ returnTo: "/account" });

	return (
		<main className="container">
			<h1>Your account</h1>
			<dl>
				<dt>Email</dt>
				<dd>{user.email}</dd>
				<dt>User ID</dt>
				<dd>
					<code>{user.id}</code>
				</dd>
				<dt>Member since</dt>
				<dd>{new Date(user.createdAt).toLocaleDateString()}</dd>
			</dl>
			<div className="links">
				<Link href="/" className="button">
					Home
				</Link>
				<SignOutButton />
			</div>
		</main>
	);
}
