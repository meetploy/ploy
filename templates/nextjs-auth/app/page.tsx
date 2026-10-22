import Link from "next/link";

import { currentUser, signInUrl } from "@meetploy/nextjs/auth";

import { SignOutButton } from "./sign-out-button";

export const dynamic = "force-dynamic";

export default async function Home() {
	const user = await currentUser();

	return (
		<main className="container">
			<h1>Welcome to your Next.js App</h1>
			<p>
				Sign-in is handled by Ploy Auth. Choose sign-in methods, such as
				passkeys or Google, Apple and GitHub, in the Ploy dashboard under{" "}
				<strong>Auth</strong>.
			</p>

			{user ? (
				<div className="links">
					<p>
						Signed in as <strong>{user.email}</strong>
					</p>
					<Link href="/account" className="button">
						Your account
					</Link>
					<SignOutButton />
				</div>
			) : (
				<div className="links">
					<a href={signInUrl("/account")} className="button">
						Sign in
					</a>
					<a
						href={signInUrl("/account").replace("/sign-in", "/sign-up")}
						className="button"
					>
						Create an account
					</a>
				</div>
			)}
		</main>
	);
}
