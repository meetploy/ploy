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
import { useRouter } from "next/navigation";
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
import { useDashboardContext } from "@/lib/dashboard-context";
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

interface CreateProjectData {
	name: string;
	organizationId: string;
	repositoryId: string;
	description?: string;
	visibility: "public" | "private";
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
	const { selectedOrganization } = useDashboardContext();
	const router = useRouter();

	// Fetch organizations as fallback if not available from context
	const { data: organizationsData } = api.useQuery("get", "/orgs", {});
	const fallbackOrganization = organizationsData?.organizations?.[0] || null;
	const currentOrganization = selectedOrganization || fallbackOrganization;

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
					source: "database",
				},
			},
		} as any,
	);

	// Create repository mutation
	const createRepoMutation = api.useMutation(
		"post",
		"/github/repositories" as any,
	);

	// Create organization mutation
	const createOrgMutation = api.useMutation("post", "/orgs");

	// Create project mutation
	const createProjectMutation = api.useMutation("post", "/projects" as any);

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

		// Sort by updated_at
		return filtered.sort((a: Repository, b: Repository) => {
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

	const handleSelectRepository = async (repo: Repository) => {
		let organizationToUse = currentOrganization;

		// If no organization exists, create a default one
		if (!organizationToUse) {
			try {
				const orgResult = await createOrgMutation.mutateAsync({
					body: {
						name: "Default Organization",
					},
				});
				organizationToUse = orgResult.organization;

				toast({
					title: "Organization created",
					description: "A default organization has been created for you.",
				});
			} catch (error) {
				toast({
					title: "Failed to create organization",
					description:
						error instanceof Error ? error.message : "Unknown error occurred",
					variant: "destructive",
				});
				return;
			}
		}

		try {
			// Create documentation project
			const projectData: CreateProjectData = {
				name: `${repo.name} Documentation`,
				organizationId: organizationToUse.id,
				repositoryId: repo.id.toString(),
				description: repo.description || `Documentation for ${repo.full_name}`,
				visibility: repo.private ? "private" : "public",
			};

			const result = await createProjectMutation.mutateAsync({
				body: projectData,
			});

			posthog.capture("documentation_project_created", {
				context: "onboarding",
				repository_name: repo.full_name,
				project_id: result.project.id,
			});

			toast({
				title: "Documentation project created!",
				description: `${repo.full_name} documentation project has been created.`,
			});

			// Redirect to the project page
			router.push(`/project/${organizationToUse.id}/${result.project.id}`);

			// Complete onboarding
			onComplete?.();
		} catch (error) {
			toast({
				title: "Failed to create documentation project",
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
				<h2 className="text-2xl font-semibold">Choose a Repository</h2>
				<p className="text-muted-foreground">
					Select a repository to create a documentation project, or create a new
					one
				</p>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Github className="h-5 w-5" />
						Your GitHub Repositories
					</CardTitle>
					<CardDescription>
						Select an existing repository to create a documentation project or
						create a new one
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
										<Button
											size="sm"
											onClick={() => handleSelectRepository(repo)}
											disabled={createProjectMutation.isPending}
										>
											{createProjectMutation.isPending ? (
												<Loader2 className="h-4 w-4 animate-spin" />
											) : (
												"Select"
											)}
										</Button>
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
