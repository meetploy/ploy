"use client";

import { SignUpForm } from "@meetploy/auth-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export default function SignUpPage() {
	const router = useRouter();

	return (
		<div className="auth-container">
			<h1>Create Account</h1>
			<SignUpForm
				fields={["name"]}
				onSuccess={() => router.push("/dashboard")}
			/>
			<p>
				Already have an account? <Link href="/login">Sign in</Link>
			</p>
		</div>
	);
}
