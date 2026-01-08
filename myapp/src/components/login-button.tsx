"use client";

import { useRouter } from "next/navigation";

export function LoginButton() {
	const router = useRouter();

	const handleLogin = () => {
		// Generate a random state for CSRF protection
		const state = crypto.randomUUID();
		// Store state in sessionStorage for verification on callback
		sessionStorage.setItem("ploy_auth_state", state);

		// Redirect to API endpoint that will redirect to Ploy login
		router.push(`/api/auth/login?state=${state}`);
	};

	return (
		<button
			onClick={handleLogin}
			className="rounded-lg bg-blue-600 px-6 py-3 font-semibold text-white transition-colors hover:bg-blue-700"
		>
			Login with Ploy
		</button>
	);
}
