import { Github, FileText, Settings } from "lucide-react";
import Link from "next/link";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

export default function Dashboard() {
	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex flex-col md:flex-row items-center justify-between space-y-2">
					<div>
						<h1 className="text-3xl font-bold tracking-tight">
							Documentation Dashboard
						</h1>
						<p className="text-sm text-muted-foreground mt-1">
							Manage your documentation projects and connected repositories
						</p>
					</div>
					<div className="flex items-center space-x-2">
						<Button asChild>
							<Link href="/dashboard/repositories/connect">
								<Github className="mr-2 h-4 w-4" />
								Connect Repository
							</Link>
						</Button>
					</div>
				</div>

				<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
					<Card>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">
								Connected Repositories
							</CardTitle>
							<Github className="text-muted-foreground h-4 w-4" />
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">0</div>
							<p className="text-muted-foreground text-xs">
								GitHub repositories syncing documentation
							</p>
						</CardContent>
					</Card>

					<Card>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">
								Documentation Files
							</CardTitle>
							<FileText className="text-muted-foreground h-4 w-4" />
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">0</div>
							<p className="text-muted-foreground text-xs">
								.mdx files synchronized from repositories
							</p>
						</CardContent>
					</Card>

					<Card>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">Last Sync</CardTitle>
							<Settings className="text-muted-foreground h-4 w-4" />
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">Never</div>
							<p className="text-muted-foreground text-xs">
								Last repository synchronization
							</p>
						</CardContent>
					</Card>
				</div>

				<div className="grid gap-4 md:grid-cols-2">
					<Card>
						<CardHeader>
							<CardTitle>Quick Actions</CardTitle>
							<CardDescription>
								Get started with your documentation platform
							</CardDescription>
						</CardHeader>
						<CardContent className="space-y-2">
							<Button
								asChild
								variant="outline"
								className="w-full justify-start"
							>
								<Link href="/dashboard/repositories/connect">
									<Github className="mr-2 h-4 w-4" />
									Connect GitHub Repository
								</Link>
							</Button>
							<Button
								asChild
								variant="outline"
								className="w-full justify-start"
							>
								<Link href="/dashboard/repositories">
									<FileText className="mr-2 h-4 w-4" />
									View All Repositories
								</Link>
							</Button>
							<Button
								asChild
								variant="outline"
								className="w-full justify-start"
							>
								<Link href="/dashboard/settings">
									<Settings className="mr-2 h-4 w-4" />
									Project Settings
								</Link>
							</Button>
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle>Recent Activity</CardTitle>
							<CardDescription>
								Latest updates to your documentation
							</CardDescription>
						</CardHeader>
						<CardContent>
							<div className="flex items-center justify-center h-32 text-muted-foreground">
								No recent activity
							</div>
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
