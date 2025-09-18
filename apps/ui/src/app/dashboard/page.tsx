"use client";

import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAuthClient } from "@/lib/auth-client";

export default function DashboardPage() {
	const { useSession, signOut } = useAuthClient();
	const { data: session, isPending } = useSession();
	const router = useRouter();

	useEffect(() => {
		if (!isPending && !session) {
			router.push("/");
		}
	}, [session, isPending, router]);

	if (isPending) {
		return (
			<div className="min-h-screen bg-gray-50 p-8">
				<div className="mx-auto max-w-4xl">
					<div className="animate-pulse">
						<div className="h-8 w-48 bg-gray-200 rounded mb-4"></div>
						<div className="h-4 w-96 bg-gray-200 rounded mb-8"></div>
						<div className="space-y-4">
							<div className="h-32 bg-gray-200 rounded"></div>
							<div className="h-32 bg-gray-200 rounded"></div>
							<div className="h-32 bg-gray-200 rounded"></div>
						</div>
					</div>
				</div>
			</div>
		);
	}

	if (!session) {
		return null;
	}

	const mockRepositories = [
		{
			id: "1",
			name: "awesome-docs",
			fullName: "johndoe/awesome-docs",
			description: "Comprehensive documentation for our awesome project",
			isPrivate: false,
			syncStatus: "completed" as const,
			lastSyncAt: new Date("2024-09-18T10:30:00Z"),
			fileCount: 15,
		},
		{
			id: "2",
			name: "api-documentation",
			fullName: "johndoe/api-documentation",
			description: "REST API documentation and examples",
			isPrivate: true,
			syncStatus: "syncing" as const,
			lastSyncAt: new Date("2024-09-18T09:15:00Z"),
			fileCount: 8,
		},
		{
			id: "3",
			name: "user-guide",
			fullName: "johndoe/user-guide",
			description: null,
			isPrivate: false,
			syncStatus: "failed" as const,
			lastSyncAt: new Date("2024-09-17T14:20:00Z"),
			fileCount: 0,
		},
	];

	const getSyncStatusColor = (status: string) => {
		switch (status) {
			case "completed":
				return "bg-green-100 text-green-800";
			case "syncing":
				return "bg-blue-100 text-blue-800";
			case "failed":
				return "bg-red-100 text-red-800";
			case "pending":
				return "bg-gray-100 text-gray-800";
			default:
				return "bg-gray-100 text-gray-800";
		}
	};

	return (
		<div className="min-h-screen bg-gray-50">
			<div className="border-b bg-white">
				<div className="mx-auto max-w-6xl px-8 py-4">
					<div className="flex items-center justify-between">
						<div className="flex items-center space-x-4">
							<h1 className="text-2xl font-bold text-gray-900">Doku</h1>
							<Badge variant="secondary">Documentation Platform</Badge>
						</div>
						<div className="flex items-center space-x-4">
							<div className="flex items-center space-x-2">
								<img
									src={session.user?.image || ""}
									alt={session.user?.name || ""}
									className="h-8 w-8 rounded-full"
								/>
								<span className="font-medium text-gray-700">
									{session.user?.name}
								</span>
							</div>
							<Button
								variant="outline"
								onClick={() => signOut()}
							>
								Sign Out
							</Button>
						</div>
					</div>
				</div>
			</div>

			<div className="mx-auto max-w-6xl p-8">
				<div className="mb-8">
					<div className="flex items-center justify-between">
						<div>
							<h2 className="text-2xl font-bold text-gray-900">Your
								Repositories</h2>
							<p className="text-gray-600">
								Manage your connected GitHub repositories and documentation
							</p>
						</div>
						<Button>
							<svg
								className="mr-2 h-4 w-4" fill="none" stroke="currentColor"
								viewBox="0 0 24 24"
							>
								<path
									strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
									d="M12 6v6m0 0v6m0-6h6m-6 0H6"
								/>
							</svg>
							Connect Repository
						</Button>
					</div>
				</div>

				<div className="grid gap-6">
					{mockRepositories.map((repo) => (
						<Card key={repo.id} className="hover:shadow-md transition-shadow">
							<CardHeader>
								<div className="flex items-start justify-between">
									<div className="flex-1">
										<div className="flex items-center space-x-2">
											<CardTitle className="text-lg">{repo.name}</CardTitle>
											{repo.isPrivate && (
												<Badge variant="secondary" className="text-xs">
													Private
												</Badge>
											)}
											<Badge
												className={getSyncStatusColor(repo.syncStatus)}
											>
												{repo.syncStatus}
											</Badge>
										</div>
										<CardDescription className="mt-1">
											{repo.description || "No description available"}
										</CardDescription>
										<p className="text-sm text-gray-500 mt-1">
											{repo.fullName}
										</p>
									</div>
									<div className="flex space-x-2">
										<Button variant="outline" size="sm">
											View Docs
										</Button>
										<Button variant="outline" size="sm">
											Settings
										</Button>
									</div>
								</div>
							</CardHeader>
							<CardContent>
								<div
									className="flex items-center justify-between text-sm text-gray-500"
								>
									<span>{repo.fileCount} MDX files</span>
									<span>
										Last synced: {repo.lastSyncAt.toLocaleDateString()}
									</span>
								</div>
							</CardContent>
						</Card>
					))}
				</div>

				{mockRepositories.length === 0 && (
					<div className="text-center py-12">
						<svg
							className="mx-auto h-12 w-12 text-gray-400" fill="none"
							stroke="currentColor" viewBox="0 0 24 24"
						>
							<path
								strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
								d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
							/>
						</svg>
						<h3 className="mt-4 text-lg font-medium text-gray-900">
							No repositories connected
						</h3>
						<p className="mt-2 text-gray-500">
							Connect your first GitHub repository to get started with Doku.
						</p>
						<Button className="mt-4">
							Connect Repository
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}
