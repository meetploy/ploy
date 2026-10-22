import { useState } from "react";

import {
	SignedIn,
	SignedOut,
	SignInForm,
	SignUpForm,
	UserButton,
	UserProfile,
	useAuth,
} from "@meetploy/auth-react";

interface ProfileResponse {
	message?: string;
	error?: string;
}

async function loadProfile(): Promise<string> {
	const response = await fetch("/api/profile");
	const data: ProfileResponse = await response.json();
	return data.message ?? data.error ?? "No response";
}

function ProfileFromWorker() {
	const [message, setMessage] = useState<string | null>(null);

	return (
		<section className="panel">
			<button
				type="button"
				onClick={() => {
					void loadProfile().then(setMessage);
				}}
			>
				Call the worker
			</button>
			{message && <p data-testid="worker-message">{message}</p>}
		</section>
	);
}

export default function App() {
	const { isLoading } = useAuth();
	const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");

	return (
		<main>
			<header>
				<h1>Ploy Auth + React</h1>
				<SignedIn>
					<UserButton afterSignOutUrl="/" />
				</SignedIn>
			</header>

			{isLoading && <p>Loading…</p>}

			<SignedOut>
				{mode === "sign-in" ? (
					<SignInForm
						onSignUpClick={() => {
							setMode("sign-up");
						}}
					/>
				) : (
					<SignUpForm
						fields={["name"]}
						onSignInClick={() => {
							setMode("sign-in");
						}}
					/>
				)}
				<p className="hint">
					Prefer zero UI code? Try the{" "}
					<a href="/_ploy/auth/sign-in?redirectTo=/">hosted sign-in page</a>.
				</p>
			</SignedOut>

			<SignedIn>
				<ProfileFromWorker />
				<UserProfile afterSignOutUrl="/" />
			</SignedIn>
		</main>
	);
}
