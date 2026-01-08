import { redirect } from "next/navigation";

import { getSession } from "@/lib/auth";

export default async function DashboardPage() {
	const session = await getSession();

	if (!session) {
		redirect("/login");
	}

	const user = session.user;

	return (
		<div className="min-h-screen bg-gray-50">
			<nav className="border-b bg-white">
				<div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4">
					<h1 className="text-xl font-bold">MyApp Dashboard</h1>
					<div className="flex items-center gap-4">
						<span className="text-gray-600">{user.email}</span>
						<a
							href="/api/auth/logout"
							className="rounded-md bg-gray-100 px-4 py-2 text-sm text-gray-700 transition-colors hover:bg-gray-200"
						>
							Sign out
						</a>
					</div>
				</div>
			</nav>

			<main className="mx-auto max-w-7xl px-4 py-8">
				<div className="rounded-lg bg-white p-6 shadow-sm">
					<h2 className="mb-4 text-2xl font-semibold">
						Welcome, {user.name || user.email}!
					</h2>
					<p className="text-gray-600">
						You are successfully authenticated with Ploy.
					</p>

					<div className="mt-6 rounded-md bg-gray-50 p-4">
						<h3 className="mb-2 text-sm font-medium text-gray-700">
							Your Profile
						</h3>
						<dl className="space-y-2 text-sm">
							<div className="flex">
								<dt className="w-24 text-gray-500">User ID:</dt>
								<dd className="text-gray-900">{user.id}</dd>
							</div>
							<div className="flex">
								<dt className="w-24 text-gray-500">Email:</dt>
								<dd className="text-gray-900">{user.email}</dd>
							</div>
							{user.name && (
								<div className="flex">
									<dt className="w-24 text-gray-500">Name:</dt>
									<dd className="text-gray-900">{user.name}</dd>
								</div>
							)}
							{user.image && (
								<div className="flex items-center">
									<dt className="w-24 text-gray-500">Avatar:</dt>
									<dd>
										<img
											src={user.image}
											alt="Profile"
											className="h-8 w-8 rounded-full"
										/>
									</dd>
								</div>
							)}
						</dl>
					</div>
				</div>
			</main>
		</div>
	);
}
