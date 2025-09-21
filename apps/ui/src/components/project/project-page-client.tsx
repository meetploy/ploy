"use client";

import {
	BookOpen,
	ExternalLink,
	Github,
	Globe,
	Lock,
	Settings,
} from "lucide-react";
import Link from "next/link";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

import type { Project, Repository } from "@/lib/types";

interface ProjectPageClientProps {
	project: Project;
	repository: Repository | null;
	orgId: string;
}

export function ProjectPageClient({
	project,
	repository,
	orgId,
}: ProjectPageClientProps) {
	return (
		<div className="container mx-auto px-4 py-8">
			{/* Header */}
			<div className="mb-8">
				<div className="flex items-start justify-between">
					<div className="flex-1">
						<div className="flex items-center gap-3 mb-2">
							<BookOpen className="h-8 w-8 text-primary" />
							<h1 className="text-3xl font-bold">{project.name}</h1>
							<Badge
								variant={
									project.visibility === "private" ? "secondary" : "default"
								}
							>
								{project.visibility === "private" ? (
									<>
										<Lock className="h-3 w-3 mr-1" />
										Private
									</>
								) : (
									<>
										<Globe className="h-3 w-3 mr-1" />
										Public
									</>
								)}
							</Badge>
						</div>
						{project.description && (
							<p className="text-lg text-muted-foreground max-w-2xl">
								{project.description}
							</p>
						)}
					</div>
					<div className="flex gap-2">
						<Button variant="outline" asChild>
							<Link href={`/project/${orgId}/${project.id}/settings`}>
								<Settings className="h-4 w-4 mr-2" />
								Settings
							</Link>
						</Button>
						{repository && (
							<Button variant="outline" asChild>
								<Link
									href={repository.url}
									target="_blank"
									rel="noopener noreferrer"
								>
									<Github className="h-4 w-4 mr-2" />
									View Repository
									<ExternalLink className="h-3 w-3 ml-1" />
								</Link>
							</Button>
						)}
					</div>
				</div>
			</div>

			{/* Main Content */}
			<div className="grid gap-6 lg:grid-cols-3">
				{/* Repository Information */}
				{repository && (
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Github className="h-5 w-5" />
								Repository
							</CardTitle>
							<CardDescription>
								Connected GitHub repository information
							</CardDescription>
						</CardHeader>
						<CardContent className="space-y-4">
							<div>
								<h4 className="font-medium">{repository.fullName}</h4>
								{repository.description && (
									<p className="text-sm text-muted-foreground mt-1">
										{repository.description}
									</p>
								)}
							</div>
							<div className="flex items-center gap-4 text-sm text-muted-foreground">
								{repository.language && <span>{repository.language}</span>}
								{repository.private && (
									<Badge variant="secondary" className="text-xs">
										Private
									</Badge>
								)}
							</div>
							<div className="flex gap-2">
								<Button variant="outline" size="sm" asChild>
									<Link
										href={repository.url}
										target="_blank"
										rel="noopener noreferrer"
									>
										View on GitHub
										<ExternalLink className="h-3 w-3 ml-1" />
									</Link>
								</Button>
							</div>
						</CardContent>
					</Card>
				)}

				{/* Documentation Status */}
				<Card>
					<CardHeader>
						<CardTitle>Documentation Status</CardTitle>
						<CardDescription>
							Current status of your documentation project
						</CardDescription>
					</CardHeader>
					<CardContent>
						<div className="space-y-4">
							<div className="flex items-center justify-between">
								<span className="text-sm">Project Status</span>
								<Badge variant="default">Active</Badge>
							</div>
							<div className="flex items-center justify-between">
								<span className="text-sm">Last Sync</span>
								<span className="text-sm text-muted-foreground">
									{repository?.lastSyncAt
										? new Date(repository.lastSyncAt).toLocaleDateString()
										: "Never"}
								</span>
							</div>
							<div className="flex items-center justify-between">
								<span className="text-sm">Files Count</span>
								<span className="text-sm text-muted-foreground">0</span>
							</div>
						</div>
					</CardContent>
				</Card>

				{/* Quick Actions */}
				<Card>
					<CardHeader>
						<CardTitle>Quick Actions</CardTitle>
						<CardDescription>
							Common tasks for your documentation project
						</CardDescription>
					</CardHeader>
					<CardContent>
						<div className="space-y-2">
							<Button
								variant="outline"
								size="sm"
								className="w-full justify-start"
							>
								<BookOpen className="h-4 w-4 mr-2" />
								Browse Documentation
							</Button>
							<Button
								variant="outline"
								size="sm"
								className="w-full justify-start"
							>
								<Settings className="h-4 w-4 mr-2" />
								Project Settings
							</Button>
							{repository && (
								<Button
									variant="outline"
									size="sm"
									className="w-full justify-start"
									asChild
								>
									<Link
										href={repository.url}
										target="_blank"
										rel="noopener noreferrer"
									>
										<Github className="h-4 w-4 mr-2" />
										View Repository
									</Link>
								</Button>
							)}
						</div>
					</CardContent>
				</Card>
			</div>

			{/* Documentation Files */}
			<Card className="mt-6">
				<CardHeader>
					<CardTitle>Documentation Files</CardTitle>
					<CardDescription>
						Files from your connected repository
					</CardDescription>
				</CardHeader>
				<CardContent>
					<div className="text-center py-12">
						<BookOpen className="h-12 w-12 mx-auto text-muted-foreground mb-4" />
						<h3 className="text-lg font-medium mb-2">
							No documentation files yet
						</h3>
						<p className="text-muted-foreground max-w-md mx-auto">
							{repository
								? "Files will appear here once they're synced from your repository. Make sure you have .mdx files in your repository."
								: "Connect a repository to start syncing documentation files."}
						</p>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
