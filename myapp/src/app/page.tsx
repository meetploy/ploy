import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { LoginButton } from "@/components/login-button";

export default async function Home() {
	const cookieStore = await cookies();
	const sessionId = cookieStore.get("session_id");

	// If user has a session, redirect to dashboard
	if (sessionId) {
		redirect("/dashboard");
	}

	return (
		<div className="flex min-h-screen flex-col items-center justify-center">
			<div className="mx-auto max-w-md text-center">
				<h1 className="mb-4 text-4xl font-bold">Welcome to MyApp</h1>
				<p className="mb-8 text-gray-600 dark:text-gray-400">
					Sign in with your Ploy account to get started.
				</p>
				<LoginButton />
			</div>
		</div>
	);
}
