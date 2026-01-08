"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";

const PLOY_AUTHORIZE_URL =
	process.env.NEXT_PUBLIC_PLOY_AUTHORIZE_URL ||
	"http://localhost:4002/oauth/authorize";
const PLOY_CLIENT_ID =
	process.env.NEXT_PUBLIC_PLOY_CLIENT_ID || "ploy_myapp_client";
const PLOY_REDIRECT_URI =
	process.env.NEXT_PUBLIC_PLOY_REDIRECT_URI ||
	"http://localhost:3003/api/auth/callback/ploy";

function generateUUID(): string {
	if (
		typeof crypto !== "undefined" &&
		typeof crypto.randomUUID === "function"
	) {
		return crypto.randomUUID();
	}
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
		const r = (Math.random() * 16) | 0;
		const v = c === "x" ? r : (r & 0x3) | 0x8;
		return v.toString(16);
	});
}

function LoginContent() {
	const searchParams = useSearchParams();
	const error = searchParams.get("error");

	function handleSignIn() {
		const state = generateUUID();

		sessionStorage.setItem("oauth_state", state);

		const authorizeUrl = new URL(PLOY_AUTHORIZE_URL);
		authorizeUrl.searchParams.set("response_type", "code");
		authorizeUrl.searchParams.set("client_id", PLOY_CLIENT_ID);
		authorizeUrl.searchParams.set("redirect_uri", PLOY_REDIRECT_URI);
		authorizeUrl.searchParams.set("state", state);

		window.location.href = authorizeUrl.toString();
	}

	return (
		<div className="flex min-h-screen flex-col items-center justify-center bg-gray-50">
			<div className="w-full max-w-md space-y-8 rounded-lg bg-white p-8 shadow-md">
				<div className="text-center">
					<h1 className="text-3xl font-bold text-gray-900">Welcome to MyApp</h1>
					<p className="mt-2 text-gray-600">Sign in to access your dashboard</p>
				</div>

				{error && (
					<div className="rounded-md bg-red-50 p-4">
						<p className="text-sm text-red-700">
							{error === "missing_code"
								? "Authorization code missing"
								: error === "token_exchange_failed"
									? "Failed to exchange token"
									: error === "userinfo_failed"
										? "Failed to fetch user info"
										: error === "callback_failed"
											? "OAuth callback failed"
											: error}
						</p>
					</div>
				)}

				<button
					onClick={handleSignIn}
					className="flex w-full items-center justify-center gap-3 rounded-lg bg-black px-4 py-3 text-white transition-colors hover:bg-gray-800"
				>
					<svg
						className="h-5 w-5"
						fill="currentColor"
						viewBox="0 0 24 24"
						aria-hidden="true"
					>
						<path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z" />
					</svg>
					Sign in with Ploy
				</button>
			</div>
		</div>
	);
}

export default function LoginPage() {
	return (
		<Suspense
			fallback={
				<div className="flex min-h-screen items-center justify-center bg-gray-50">
					<div className="text-gray-500">Loading...</div>
				</div>
			}
		>
			<LoginContent />
		</Suspense>
	);
}
