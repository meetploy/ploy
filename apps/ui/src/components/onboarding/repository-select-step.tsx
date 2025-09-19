"use client";

import {
	Github,
	Search,
	Plus,
	ExternalLink,
	Loader2,
	Star,
	GitFork,
} from "lucide-react";
import { usePostHog } from "posthog-js/react";
import { useState, useMemo } from "react";

import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/lib/components/dialog";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { Separator } from "@/lib/components/separator";
import { toast } from "@/lib/components/use-toast";
import { useApi } from "@/lib/fetch-client";

interface Repository {
	id: number;
	name: string;
	full_name: string;
	description?: string;
	private: boolean;
	html_url: string;
	default_branch: string;
	language?: string;
	stargazers_count: number;
	forks_count: number;
	updated_at: string;
	pushed_at: string;
	connected: boolean;
}

interface RepositorySelectStepProps {
	onComplete?: () => void;
	onSkip?: () => void;
}

export function RepositorySelectStep({
	onComplete,
	onSkip,
}: RepositorySelectStepProps) {
	const [searchQuery, setSearchQuery] = useState("");
	const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
	const [newRepoData, setNewRepoData] = useState({
		name: "",
		description: "",
		private: false,
	});
	const posthog = usePostHog();
	const api = useApi();

	// Fetch GitHub repositories
	const {
		data: reposData,
		isLoading: isLoadingRepos,
		error: reposError,
	} = api.useQuery(
		"get",
		"/github/repositories" as any,
		{
			params: {
				query: {
					search: searchQuery || undefined,
					per_page: "30",
				},
			},
		} as any,
	);

	// Create repository mutation
	const createRepoMutation = api.useMutation(
		"post",
		"/github/repositories" as any,
	);

	// Connect repository mutation
	const connectRepoMutation = api.useMutation(
		"post",
		"/github/repositories/{id}/connect" as any,
	);

	const repositories = reposData?.repositories || [];

	// Filter and sort repositories
	const filteredRepos = useMemo(() => {
		let filtered = repositories;

		if (searchQuery) {
			filtered = filtered.filter(
				(repo: Repository) =>
					repo.full_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
					repo.description?.toLowerCase().includes(searchQuery.toLowerCase()),
			);
		}

		// Show connected repos first, then sort by updated_at
		return filtered.sort((a: Repository, b: Repository) => {
			if (a.connected && !b.connected) {
				return -1;
			}
			if (!a.connected && b.connected) {
				return 1;
			}
			return (
				new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
			);
		});
	}, [repositories, searchQuery]);

	// Show only first 3 repositories
	const displayRepos = filteredRepos.slice(0, 3);

	const handleCreateRepository = async () => {
		if (!newRepoData.name.trim()) {
			toast({
				title: "Repository name is required",
				variant: "destructive",
			});
			return;
		}

		try {
			const result = await createRepoMutation.mutateAsync({
				body: {
					name: newRepoData.name,
					description: newRepoData.description,
					private: newRepoData.private,
					auto_init: true,
					gitignore_template: "Node",
				},
			});

			posthog.capture("repository_created", {
				context: "onboarding",
				repository_name: newRepoData.name,
				private: newRepoData.private,
			});

			toast({
				title: "Repository created successfully!",
				description: `${newRepoData.name} has been created and connected.`,
			});

			setIsCreateDialogOpen(false);
			setNewRepoData({ name: "", description: "", private: false });

			// Redirect to install GitHub app
			if (result.install_app_url) {
				window.open(result.install_app_url, "_blank");
			}

			// Complete onboarding after a delay
			setTimeout(() => {
				onComplete?.();
			}, 2000);
		} catch (error) {
			toast({
				title: "Failed to create repository",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	const handleConnectRepository = async (repo: Repository) => {
		try {
			await connectRepoMutation.mutateAsync({
				params: { path: { id: repo.id.toString() } },
			});

			posthog.capture("repository_connected", {
				context: "onboarding",
				repository_name: repo.full_name,
			});

			// Install GitHub app
			const githubAppName =
				process.env.NEXT_PUBLIC_GITHUB_APP_NAME || "doku-test";
			const installUrl = `https://github.com/apps/${githubAppName}/installations/new/permissions?target_id=${repo.id}`;
			window.open(installUrl, "_blank");

			toast({
				title: "Repository connected!",
				description: `${repo.full_name} will be synced with your documentation.`,
			});

			// Complete onboarding after a delay
			setTimeout(() => {
				onComplete?.();
			}, 2000);
		} catch (error) {
			toast({
				title: "Failed to connect repository",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	const handleSkip = () => {
		posthog.capture("repository_selection_skipped", { context: "onboarding" });
		onSkip?.();
	};

	if (reposError) {
		return (
			<div className="space-y-6">
				<div className="text-center space-y-2">
					<h2 className="text-2xl font-semibold">Connect a Repository</h2>
					<p className="text-muted-foreground">
						There was an error loading your GitHub repositories.
					</p>
				</div>
				<Card>
					<CardContent className="pt-6">
						<p className="text-sm text-muted-foreground mb-4">
							Please make sure you've connected your GitHub account and try
							again.
						</p>
						<Button onClick={handleSkip} className="w-full">
							Skip for now
						</Button>
					</CardContent>
				</Card>
			</div>
		);
	}

	return (
		<div className="space-y-6">
			<div className="text-center space-y-2">
				<h2 className="text-2xl font-semibold">Select a Repository</h2>
				<p className="text-muted-foreground">
					Choose a repository to start documenting, or create a new one
				</p>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Github className="h-5 w-5" />
						Your GitHub Repositories
					</CardTitle>
					<CardDescription>
						Connect an existing repository or create a new one for documentation
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<div className="flex gap-2">
						<div className="relative flex-1">
							<Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />
							<Input
								placeholder="Search repositories..."
								value={searchQuery}
								onChange={(e) => setSearchQuery(e.target.value)}
								className="pl-10"
							/>
						</div>
						<Dialog
							open={isCreateDialogOpen}
							onOpenChange={setIsCreateDialogOpen}
						>
							<DialogTrigger asChild>
								<Button variant="outline">
									<Plus className="h-4 w-4 mr-2" />
									Create New
								</Button>
							</DialogTrigger>
							<DialogContent>
								<DialogHeader>
									<DialogTitle>Create New Repository</DialogTitle>
									<DialogDescription>
										Create a new GitHub repository with documentation setup
									</DialogDescription>
								</DialogHeader>
								<div className="space-y-4">
									<div>
										<Label htmlFor="repo-name">Repository Name</Label>
										<Input
											id="repo-name"
											placeholder="my-awesome-project"
											value={newRepoData.name}
											onChange={(e) =>
												setNewRepoData({ ...newRepoData, name: e.target.value })
											}
										/>
									</div>
									<div>
										<Label htmlFor="repo-description">
											Description (optional)
										</Label>
										<Input
											id="repo-description"
											placeholder="A brief description of your project"
											value={newRepoData.description}
											onChange={(e) =>
												setNewRepoData({
													...newRepoData,
													description: e.target.value,
												})
											}
										/>
									</div>
									<div className="flex items-center space-x-2">
										<input
											type="checkbox"
											id="private-repo"
											checked={newRepoData.private}
											onChange={(e) =>
												setNewRepoData({
													...newRepoData,
													private: e.target.checked,
												})
											}
											className="rounded"
										/>
										<Label htmlFor="private-repo">
											Make repository private
										</Label>
									</div>
								</div>
								<DialogFooter>
									<Button
										variant="outline"
										onClick={() => setIsCreateDialogOpen(false)}
									>
										Cancel
									</Button>
									<Button
										onClick={handleCreateRepository}
										disabled={createRepoMutation.isPending}
									>
										{createRepoMutation.isPending ? (
											<>
												<Loader2 className="mr-2 h-4 w-4 animate-spin" />
												Creating...
											</>
										) : (
											"Create Repository"
										)}
									</Button>
								</DialogFooter>
							</DialogContent>
						</Dialog>
					</div>

					{isLoadingRepos ? (
						<div className="flex items-center justify-center py-8">
							<Loader2 className="h-6 w-6 animate-spin" />
							<span className="ml-2">Loading repositories...</span>
						</div>
					) : displayRepos.length > 0 ? (
						<div className="space-y-3">
							{displayRepos.map((repo: Repository) => (
								<div
									key={repo.id}
									className="flex items-center justify-between p-4 border rounded-lg hover:bg-muted/50"
								>
									<div className="flex-1 min-w-0">
										<div className="flex items-center gap-2">
											<h4 className="font-medium truncate">{repo.full_name}</h4>
											{repo.private && (
												<span className="text-xs bg-muted px-2 py-1 rounded">
													Private
												</span>
											)}
											{repo.connected && (
												<span className="text-xs bg-green-100 text-green-800 px-2 py-1 rounded">
													Connected
												</span>
											)}
										</div>
										{repo.description && (
											<p className="text-sm text-muted-foreground mt-1 truncate">
												{repo.description}
											</p>
										)}
										<div className="flex items-center gap-4 mt-2 text-xs text-muted-foreground">
											{repo.language && <span>{repo.language}</span>}
											<div className="flex items-center gap-1">
												<Star className="h-3 w-3" />
												<span>{repo.stargazers_count}</span>
											</div>
											<div className="flex items-center gap-1">
												<GitFork className="h-3 w-3" />
												<span>{repo.forks_count}</span>
											</div>
										</div>
									</div>
									<div className="flex items-center gap-2 ml-4">
										<Button
											variant="outline"
											size="sm"
											onClick={() => window.open(repo.html_url, "_blank")}
										>
											<ExternalLink className="h-4 w-4" />
										</Button>
										{repo.connected ? (
											<Button variant="outline" size="sm" disabled>
												Connected
											</Button>
										) : (
											<Button
												size="sm"
												onClick={() => handleConnectRepository(repo)}
												disabled={connectRepoMutation.isPending}
											>
												{connectRepoMutation.isPending ? (
													<Loader2 className="h-4 w-4 animate-spin" />
												) : (
													"Connect"
												)}
											</Button>
										)}
									</div>
								</div>
							))}
							{filteredRepos.length > 3 && (
								<p className="text-sm text-muted-foreground text-center pt-2">
									Showing 3 of {filteredRepos.length} repositories
								</p>
							)}
						</div>
					) : (
						<div className="text-center py-8 text-muted-foreground">
							<Github className="h-12 w-12 mx-auto mb-4 opacity-50" />
							<p>No repositories found</p>
							<p className="text-sm">Create a new repository to get started</p>
						</div>
					)}

					<Separator />

					<div className="flex justify-between">
						<Button variant="outline" onClick={handleSkip}>
							Skip for now
						</Button>
						<div className="text-sm text-muted-foreground">
							You can connect repositories later from your dashboard
						</div>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
