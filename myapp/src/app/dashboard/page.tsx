import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { db } from "@/lib/db";
import { callPloyApi } from "@/lib/ploy-auth";
import { userSession } from "@/lib/schema";

interface Organization {
	id: string;
	name: string;
}

interface OrgsResponse {
	organizations: Organization[];
}

async function getSession() {
	const cookieStore = await cookies();
	const sessionId = cookieStore.get("session_id");

	if (!sessionId?.value) {
		return null;
	}

	const session = await db.query.userSession.findFirst({
		where: eq(userSession.id, sessionId.value),
	});

	if (!session || session.expiresAt < new Date()) {
		return null;
	}

	return session;
}

async function logout() {
	"use server";

	const cookieStore = await cookies();
	const sessionId = cookieStore.get("session_id");

	if (sessionId?.value) {
		// Delete session from database
		await db.delete(userSession).where(eq(userSession.id, sessionId.value));
	}

	// Clear cookie
	cookieStore.delete("session_id");

	redirect("/");
}

export default async function Dashboard() {
	const session = await getSession();

	if (!session) {
		redirect("/");
	}

	// Fetch organizations from Ploy API
	let organizations: Organization[] = [];
	try {
		const response = await callPloyApi<OrgsResponse>(
			"/orgs",
			session.ploySessionToken,
		);
		organizations = response.organizations || [];
	} catch (_error) {
		// Failed to fetch organizations - continue with empty list
	}

	return (
		<div className="min-h-screen p-8">
			<div className="mx-auto max-w-4xl">
				<div className="mb-8 flex items-center justify-between">
					<div>
						<h1 className="text-3xl font-bold">Dashboard</h1>
						<p className="text-gray-600 dark:text-gray-400">
							Welcome back, {session.name || session.email}!
						</p>
					</div>
					<form action={logout}>
						<button
							type="submit"
							className="rounded-lg bg-gray-200 px-4 py-2 text-gray-800 transition-colors hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
						>
							Logout
						</button>
					</form>
				</div>

				<div className="rounded-lg border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-800">
					<h2 className="mb-4 text-xl font-semibold">Your Information</h2>
					<div className="space-y-2">
						<p>
							<span className="font-medium">Email:</span> {session.email}
						</p>
						<p>
							<span className="font-medium">Name:</span>{" "}
							{session.name || "Not set"}
						</p>
						<p>
							<span className="font-medium">Ploy User ID:</span>{" "}
							{session.ployUserId}
						</p>
					</div>
				</div>

				<div className="mt-6 rounded-lg border border-gray-200 bg-white p-6 dark:border-gray-700 dark:bg-gray-800">
					<h2 className="mb-4 text-xl font-semibold">
						Your Ploy Organizations
					</h2>
					{organizations.length > 0 ? (
						<ul className="space-y-2">
							{organizations.map((org) => (
								<li
									key={org.id}
									className="rounded-md border border-gray-100 bg-gray-50 p-3 dark:border-gray-600 dark:bg-gray-700"
								>
									<span className="font-medium">{org.name}</span>
									<span className="ml-2 text-sm text-gray-500 dark:text-gray-400">
										({org.id})
									</span>
								</li>
							))}
						</ul>
					) : (
						<p className="text-gray-500 dark:text-gray-400">
							No organizations found.
						</p>
					)}
				</div>
			</div>
		</div>
	);
}
