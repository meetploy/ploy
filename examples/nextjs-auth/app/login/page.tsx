"use client";

import { SignInForm } from "@meetploy/auth-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export default function LoginPage() {
	const router = useRouter();

	return (
		<div className="auth-container">
			<h1>Sign In</h1>
			<SignInForm onSuccess={() => router.push("/dashboard")} />
			<p>
				Don&apos;t have an account? <Link href="/signup">Sign up</Link>
			</p>
		</div>
	);
}
