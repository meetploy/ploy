"use client";

import {
	Github,
	Search,
	Plus,
	ExternalLink,
	Loader2,
	Star,
	GitFork,
	RefreshCw,
} from "lucide-react";
import { useState, useMemo } from "react";

import { toast } from "@/components/ui/use-toast";
import { useAnalytics } from "@/lib/analytics";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
	Input,
	Label,
	RadioGroup,
	RadioGroupItem,
} from "@meetploy/storybook";

export type TemplateType = "nextjs" | "nextjs-auth" | "worker" | null;

export const TEMPLATE_OPTIONS: {
	value: NonNullable<TemplateType>;
	label: string;
	description: string;
}[] = [
	{
		value: "nextjs",
		label: "Next.js",
		description: "Full-stack React framework with SSR support",
	},
	{
		value: "nextjs-auth",
		label: "Next.js with Auth",
		description:
			"Next.js with Ploy Auth: hosted sign-in, sessions and a protected account page",
	},
	{
		value: "worker",
		label: "Worker",
		description: "Lightweight edge worker for APIs and serverless functions",
	},
];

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

interface RepositorySelectorProps {
	onRepositorySelect: (repository: Repository) => void;
	onRepositoryCreate: (repository: Repository, template: TemplateType) => void;
	selectedRepositoryId?: number | null;
	maxDisplay?: number;
	isLoading?: boolean;
	hideCreateButton?: boolean;
}

export function RepositorySelector({
	onRepositorySelect,
	onRepositoryCreate,
	selectedRepositoryId,
	maxDisplay = 5,
	isLoading: externalIsLoading = false,
	hideCreateButton = false,
}: RepositorySelectorProps) {
	const [searchQuery, setSearchQuery] = useState("");
	const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
	const [newRepoData, setNewRepoData] = useState({
		name: "",
		description: "",
		private: false,
	});
	const [selectedTemplate, setSelectedTemplate] =
		useState<TemplateType>("nextjs");
	const { capture } = useAnalytics();
	const api = useApi();
	const config = useAppConfig();

	const {
		data: reposData,
		isLoading: isLoadingRepos,
		error: reposError,
		refetch: refetchRepos,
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

	const createRepoMutation = api.useMutation(
		"post",

		"/github/repositories" as any,
	);

	const filteredRepos = useMemo(() => {
		const repositories = reposData?.repositories ?? [];
		let filtered = repositories;

		if (searchQuery) {
			filtered = filtered.filter(
				(repo: Repository) =>
					repo.full_name.toLowerCase().includes(searchQuery.toLowerCase()) ||
					repo.description?.toLowerCase().includes(searchQuery.toLowerCase()),
			);
		}

		return filtered.sort((a: Repository, b: Repository) => {
			return (
				new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
			);
		});
	}, [reposData?.repositories, searchQuery]);

	const displayRepos = filteredRepos.slice(0, maxDisplay);

	const handleRefresh = async () => {
		capture("repositories_refreshed", { context: "repository_selector" });
		await refetchRepos();
		toast({
			title: "Repositories refreshed",
			description: "Repository list has been updated.",
		});
	};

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
					template: selectedTemplate ?? undefined,
				},
			});

			capture("repository_connected", {
				context: "repository_selector",
				is_private: newRepoData.private,
				template: selectedTemplate,
			});

			toast({
				title: "Repository created successfully!",
				description: `${newRepoData.name} has been created${selectedTemplate ? ` with ${selectedTemplate} template` : ""}.`,
			});

			setIsCreateDialogOpen(false);
			setNewRepoData({ name: "", description: "", private: false });
			setSelectedTemplate("nextjs");

			if (result.install_app_url) {
				window.open(result.install_app_url, "_blank");
			}

			if (result) {
				// Convert API response to Repository format
				const repository: Repository = {
					id: result.githubId,
					name: result.name,
					full_name: result.fullName,
					description: result.description ?? undefined,
					private: result.private,
					html_url: result.url,
					default_branch: result.defaultBranch,
					language: result.language ?? undefined,
					stargazers_count: result.stargazersCount,
					forks_count: result.forksCount,
					updated_at: result.updatedAt,
					pushed_at: result.pushedAt ?? "",
					connected: false,
				};
				onRepositoryCreate(repository, selectedTemplate);
			}
		} catch (error) {
			toast({
				title: "Failed to create repository",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	if (reposError) {
		return (
			<div className="text-center py-4 text-sm text-muted-foreground">
				<p>Error loading repositories. Please try again.</p>
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<div className="flex flex-col sm:flex-row gap-2">
				<div className="relative flex-1">
					<Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />
					<Input
						placeholder="Search repositories..."
						value={searchQuery}
						onChange={(e) => {
							setSearchQuery(e.target.value);
						}}
						className="pl-10"
					/>
				</div>
				<div className="flex gap-2">
					<Button
						variant="outline"
						size="icon"
						onClick={() => void handleRefresh()}
						disabled={isLoadingRepos}
						className="shrink-0"
					>
						<RefreshCw
							className={`h-4 w-4 ${isLoadingRepos ? "animate-spin" : ""}`}
						/>
					</Button>
					{!hideCreateButton && (
						<Dialog
							open={isCreateDialogOpen}
							onOpenChange={setIsCreateDialogOpen}
						>
							<DialogTrigger
								render={<Button variant="outline" className="shrink-0" />}
							>
								<Plus className="h-4 w-4 mr-2" />
								Create New
							</DialogTrigger>
							<DialogContent>
								<DialogHeader>
									<DialogTitle>Create New Repository</DialogTitle>
									<DialogDescription>
										Create a new GitHub repository from a template
									</DialogDescription>
								</DialogHeader>
								<div className="space-y-4">
									<div>
										<Label htmlFor="repo-name">Repository Name</Label>
										<Input
											id="repo-name"
											placeholder="my-awesome-project"
											value={newRepoData.name}
											onChange={(e) => {
												setNewRepoData({
													...newRepoData,
													name: e.target.value,
												});
											}}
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
											onChange={(e) => {
												setNewRepoData({
													...newRepoData,
													description: e.target.value,
												});
											}}
										/>
									</div>
									<div>
										<Label className="mb-3 block">Template</Label>
										<RadioGroup
											value={selectedTemplate ?? ""}
											onValueChange={(value) => {
												setSelectedTemplate(value as TemplateType);
											}}
											className="flex flex-col space-y-2"
										>
											{TEMPLATE_OPTIONS.map((option) => (
												<div
													key={option.value}
													className="flex items-start space-x-3 space-y-0"
												>
													<RadioGroupItem
														value={option.value}
														id={`template-${option.value}`}
													/>
													<div className="space-y-1 leading-none">
														<Label
															htmlFor={`template-${option.value}`}
															className="cursor-pointer font-medium"
														>
															{option.label}
														</Label>
														<p className="text-sm text-muted-foreground">
															{option.description}
														</p>
													</div>
												</div>
											))}
										</RadioGroup>
									</div>
									<div className="flex items-center space-x-2">
										<input
											type="checkbox"
											id="private-repo"
											checked={newRepoData.private}
											onChange={(e) => {
												setNewRepoData({
													...newRepoData,
													private: e.target.checked,
												});
											}}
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
										onClick={() => {
											setIsCreateDialogOpen(false);
										}}
									>
										Cancel
									</Button>
									<Button
										onClick={() => void handleCreateRepository()}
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
					)}
				</div>
			</div>

			{isLoadingRepos ? (
				<div className="flex items-center justify-center py-8">
					<Loader2 className="h-6 w-6 animate-spin" />
					<span className="ml-2 text-sm">Loading repositories...</span>
				</div>
			) : displayRepos.length > 0 ? (
				<div className="space-y-3">
					{displayRepos.map((repo: Repository) => (
						<div
							key={repo.id}
							className={`flex flex-col sm:flex-row sm:items-center sm:justify-between p-4 border rounded-lg hover:bg-muted/50 gap-3 ${selectedRepositoryId === repo.id ? "bg-muted" : ""}`}
						>
							<div className="flex-1 min-w-0">
								<div className="flex items-center gap-2 flex-wrap">
									<h4 className="font-medium truncate">{repo.full_name}</h4>
									{repo.private && (
										<span className="text-xs bg-muted px-2 py-1 rounded whitespace-nowrap">
											Private
										</span>
									)}
									{repo.connected && (
										<span className="text-xs bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200 px-2 py-1 rounded whitespace-nowrap">
											In Use
										</span>
									)}
								</div>
								{repo.description && (
									<p className="text-sm text-muted-foreground mt-1 line-clamp-2 sm:truncate">
										{repo.description}
									</p>
								)}
								<div className="flex items-center gap-3 sm:gap-4 mt-2 text-xs text-muted-foreground flex-wrap">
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
							<div className="flex items-center gap-2 sm:ml-4 self-end sm:self-auto">
								<Button
									variant="outline"
									size="sm"
									onClick={() => window.open(repo.html_url, "_blank")}
								>
									<ExternalLink className="h-4 w-4" />
								</Button>
								<Button
									size="sm"
									onClick={() => {
										onRepositorySelect(repo);
									}}
									disabled={externalIsLoading}
									variant={
										selectedRepositoryId === repo.id ? "default" : "outline"
									}
								>
									{externalIsLoading && selectedRepositoryId === repo.id ? (
										<Loader2 className="h-4 w-4 animate-spin" />
									) : selectedRepositoryId === repo.id ? (
										"Selected"
									) : (
										"Select"
									)}
								</Button>
							</div>
						</div>
					))}
					{filteredRepos.length > maxDisplay && (
						<p className="text-sm text-muted-foreground text-center pt-2">
							Showing {maxDisplay} of {filteredRepos.length} repositories
						</p>
					)}
				</div>
			) : (
				<div className="text-center py-8 text-muted-foreground">
					<Github className="h-12 w-12 mx-auto mb-4 opacity-50" />
					<p>No repositories found</p>
					<p className="text-sm mb-4">
						Create a new repository or configure the GitHub App to sync your
						existing repositories
					</p>
					<Button
						variant="outline"
						onClick={() => {
							capture("github_app_configure_clicked", {
								context: "repository_selector",
							});
							window.open(
								`https://github.com/apps/${config.githubAppName}/installations/new`,
								"_blank",
							);
						}}
					>
						<Github className="mr-2 h-4 w-4" />
						Configure GitHub App
					</Button>
				</div>
			)}
		</div>
	);
}
