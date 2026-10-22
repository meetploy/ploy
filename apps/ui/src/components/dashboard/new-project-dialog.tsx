import { useQueryClient } from "@tanstack/react-query";
import { Plus, Loader2, Settings, Github, Triangle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { MonorepoProjectPicker } from "@/components/repository/monorepo-project-picker";
import { PloyProjectCreator } from "@/components/repository/ploy-project-creator";
import { RepositoryProjectCreator } from "@/components/repository/repository-project-creator";
import { SourceProviderTabs } from "@/components/repository/source-provider-tabs";
import { toast } from "@/components/ui/use-toast";
import { useSourceProviderPreference } from "@/hooks/useSourceProviderPreference";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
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
	Input,
	Label,
	RadioGroup,
	RadioGroupItem,
	Separator,
} from "@meetploy/storybook";

import type { TemplateType } from "@/components/repository/repository-selector";
import type { Organization, Project } from "@/lib/types";
import type React from "react";

interface NewProjectDialogProps {
	isOpen: boolean;
	setIsOpen: (isOpen: boolean) => void;
	selectedOrganization: Organization | null;
	onProjectCreated: (project: Project) => void;
}

// Type for the projects query response data
interface ProjectsQueryData {
	projects: Project[];
}

interface Repository {
	id: number;
	name: string;
	full_name: string;
	description?: string;
	private: boolean;
}

export function NewProjectDialog({
	isOpen,
	setIsOpen,
	selectedOrganization,
	onProjectCreated,
}: NewProjectDialogProps) {
	const [selectedRepository, setSelectedRepository] =
		useState<Repository | null>(null);
	const [monorepoRepository, setMonorepoRepository] =
		useState<Repository | null>(null);
	const [monorepoKind, setMonorepoKind] = useState<"static" | "dynamic">(
		"dynamic",
	);
	const [isCreatingNewRepo, setIsCreatingNewRepo] = useState(false);
	const [newRepoData, setNewRepoData] = useState({
		name: "",
		description: "",
		private: false,
	});
	const [selectedTemplate, setSelectedTemplate] =
		useState<TemplateType>("nextjs");
	const [isConnectingGitHub, setIsConnectingGitHub] = useState(false);

	const queryClient = useQueryClient();
	const api = useApi();
	const config = useAppConfig();
	const { user } = useUser();
	const { signIn } = useAuth();
	const { capture } = useAnalytics();
	const { source, setSource, rememberSource } = useSourceProviderPreference(
		!!user?.hasGitHubAccount,
	);
	const [ployCreatorKey, setPloyCreatorKey] = useState(0);
	const isPloySource = source === "ploy" && config.codeStorageEnabled;

	const addProjectToCache = (project: Project) => {
		if (!selectedOrganization) {
			return;
		}
		const queryKey = api.queryOptions("get", "/orgs/{id}/projects", {
			params: { path: { id: selectedOrganization.id } },
		}).queryKey;
		queryClient.setQueryData(
			queryKey,
			(oldData: ProjectsQueryData | undefined) => {
				if (!oldData) {
					return { projects: [project] };
				}
				return { ...oldData, projects: [...oldData.projects, project] };
			},
		);
	};
	const createRepoMutation = api.useMutation("post", "/github/repositories");

	const createProjectMutation = api.useMutation("post", "/projects", {
		onSuccess: (data) => {
			addProjectToCache(data.project as Project);
			rememberSource("github");

			toast({
				title: "Project created successfully",
				description: `${data.project.name} has been created.`,
			});
		},
	});

	const createSingleProject = async (
		repository: Repository,
		kind: "static" | "dynamic",
	) => {
		if (!selectedOrganization || createProjectMutation.isPending) {
			return;
		}

		try {
			const result = await createProjectMutation.mutateAsync({
				body: {
					name: repository.name,
					organizationId: selectedOrganization.id,
					repositoryId: repository.id.toString(),
					description: repository.description ?? repository.full_name,
					visibility: repository.private ? "private" : "public",
					kind: kind,
				},
			});

			if (result.project) {
				capture("project_created", {
					context: "new_project_dialog",
					project_kind: kind,
					project_id: result.project.id,
				});
				onProjectCreated(result.project);
				setSelectedRepository(null);
				setIsOpen(false);
			}
		} catch (error) {
			console.error("Failed to create project:", error);
		}
	};

	const handleRepositorySelect = (
		repository: Repository,
		kind: "static" | "dynamic",
	) => {
		setMonorepoRepository(repository);
		setMonorepoKind(kind);
	};

	const handleCreateNewRepo = async () => {
		if (!newRepoData.name.trim()) {
			toast({
				title: "Repository name is required",
				variant: "destructive",
			});
			return;
		}

		if (!selectedOrganization) {
			return;
		}

		try {
			const repoResult = await createRepoMutation.mutateAsync({
				body: {
					name: newRepoData.name,
					description: newRepoData.description,
					private: newRepoData.private,
					template: selectedTemplate ?? undefined,
				},
			});

			toast({
				title: "Repository created successfully!",
				description: `${newRepoData.name} has been created${selectedTemplate ? ` with ${selectedTemplate} template` : ""}.`,
			});

			if (repoResult) {
				const projectResult = await createProjectMutation.mutateAsync({
					body: {
						name: repoResult.name,
						organizationId: selectedOrganization.id,
						repositoryId: repoResult.id,
						description: repoResult.description ?? repoResult.fullName,
						visibility: repoResult.private ? "private" : "public",
						kind: "dynamic",
					},
				});

				if (projectResult.project) {
					onProjectCreated(projectResult.project);
					setIsCreatingNewRepo(false);
					setNewRepoData({ name: "", description: "", private: false });
					setSelectedTemplate("nextjs");
					setIsOpen(false);
				}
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

	const getGitHubAppInstallUrl = () => {
		return `https://github.com/apps/${config.githubAppName}/installations/new`;
	};

	const handleConnectGitHub = async () => {
		setIsConnectingGitHub(true);
		try {
			await signIn.social({
				provider: "github",
				callbackURL: config.authCallbackUrl,
			});
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message ?? "Failed to connect to GitHub",
				variant: "destructive",
			});
		} finally {
			setIsConnectingGitHub(false);
		}
	};

	return (
		<Dialog
			open={isOpen}
			onOpenChange={(open) => {
				setIsOpen(open);
				if (!open) {
					setPloyCreatorKey((key) => key + 1);
					setIsCreatingNewRepo(false);
					setNewRepoData({ name: "", description: "", private: false });
					setSelectedTemplate("nextjs");
					setSelectedRepository(null);
					setMonorepoRepository(null);
				}
			}}
		>
			<DialogContent className="sm:max-w-[700px] max-h-[85vh] flex flex-col">
				<DialogHeader>
					<DialogTitle>Create New Project</DialogTitle>
					<DialogDescription>
						{isPloySource
							? "Create a Ploy Git repository and deploy by pushing to it. No GitHub account required."
							: !user?.hasGitHubAccount
								? "Connect your GitHub account to create projects."
								: monorepoRepository
									? `Scanning ${monorepoRepository.name} for ploy.yaml files…`
									: `Projects are connected to GitHub repositories. ${
											isCreatingNewRepo
												? "Create a new repository to get started."
												: "Select an existing repository or create a new one."
										}`}
					</DialogDescription>
				</DialogHeader>

				<SourceProviderTabs
					value={source}
					onChange={setSource}
					disabled={createProjectMutation.isPending}
				/>

				<div className="flex flex-col flex-1 overflow-hidden">
					<div className="space-y-4 py-4 overflow-y-auto flex-1">
						{isPloySource ? (
							<PloyProjectCreator
								key={ployCreatorKey}
								context="new_project_dialog"
								organizationId={selectedOrganization?.id}
								resolveOrganization={async () =>
									await Promise.resolve(selectedOrganization)
								}
								onProjectCreated={({ project }) => {
									addProjectToCache(project);
									rememberSource("ploy");
								}}
								onDone={({ project }) => {
									onProjectCreated(project);
									setPloyCreatorKey((key) => key + 1);
									setIsOpen(false);
								}}
							/>
						) : !user?.hasGitHubAccount ? (
							<div className="space-y-4">
								<div className="rounded-md bg-muted p-4">
									<p className="text-sm">
										You need to connect your GitHub account to create projects.
										This will allow Ploy to:
									</p>
									<ul className="mt-2 list-inside list-disc text-sm text-muted-foreground">
										<li>Access your repositories</li>
										<li>Deploy your code automatically</li>
										<li>Listen for push events to update deployments</li>
									</ul>
								</div>
								<div className="flex justify-center">
									<Button
										onClick={() => void handleConnectGitHub()}
										disabled={isConnectingGitHub}
										size="lg"
									>
										{isConnectingGitHub ? (
											<>
												<Loader2 className="mr-2 h-4 w-4 animate-spin" />
												Connecting...
											</>
										) : (
											<>
												<Github className="mr-2 h-4 w-4" />
												Connect GitHub Account
											</>
										)}
									</Button>
								</div>
							</div>
						) : monorepoRepository ? (
							<MonorepoProjectPicker
								repositoryId={monorepoRepository.id.toString()}
								repositoryName={monorepoRepository.name}
								organizationId={selectedOrganization?.id ?? ""}
								onProjectsCreated={(count) => {
									if (selectedOrganization) {
										const queryKey = api.queryOptions(
											"get",
											"/orgs/{id}/projects",
											{
												params: {
													path: { id: selectedOrganization.id },
												},
											},
										).queryKey;
										queryClient.invalidateQueries({ queryKey });
									}
									toast({
										title:
											count === 1
												? "Project created successfully"
												: `${String(count)} projects created successfully`,
									});
									setMonorepoRepository(null);
									setIsOpen(false);
								}}
								onSkip={() => {
									const repo = monorepoRepository;
									const kind = monorepoKind;
									setMonorepoRepository(null);
									void createSingleProject(repo, kind);
								}}
							/>
						) : !isCreatingNewRepo ? (
							<>
								<RepositoryProjectCreator
									onRepositorySelect={handleRepositorySelect}
									onRepositoryCreate={() => {}}
									selectedRepositoryId={selectedRepository?.id}
									maxDisplay={3}
									isLoading={createProjectMutation.isPending}
									hideCreateButton
								/>

								<div className="relative">
									<div className="absolute inset-0 flex items-center">
										<Separator />
									</div>
									<div className="relative flex justify-center text-xs uppercase">
										<span className="bg-background px-2 text-muted-foreground">
											or
										</span>
									</div>
								</div>

								<div className="flex flex-wrap justify-center gap-2">
									<Button
										variant="outline"
										onClick={() => {
											setIsCreatingNewRepo(true);
										}}
										disabled={createProjectMutation.isPending}
									>
										<Plus className="h-4 w-4 mr-2" />
										Create New Repository
									</Button>
									{selectedOrganization && (
										<Button
											variant="outline"
											disabled={createProjectMutation.isPending}
											render={
												<Link
													prefetch={true}
													href={`/dashboard/${selectedOrganization.id}/migrate`}
												/>
											}
										>
											<Triangle className="h-4 w-4 mr-2 fill-current" />
											Import from Vercel
										</Button>
									)}
								</div>
							</>
						) : (
							<div className="space-y-4">
								<div className="space-y-2">
									<Label htmlFor="repo-name">Repository Name</Label>
									<Input
										id="repo-name"
										placeholder="my-awesome-project"
										value={newRepoData.name}
										onChange={(e) => {
											setNewRepoData({ ...newRepoData, name: e.target.value });
										}}
										disabled={
											createRepoMutation.isPending ||
											createProjectMutation.isPending
										}
									/>
								</div>
								<div className="space-y-2">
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
										disabled={
											createRepoMutation.isPending ||
											createProjectMutation.isPending
										}
									/>
								</div>
								<div className="space-y-2">
									<Label className="mb-3 block">Template</Label>
									<RadioGroup
										value={selectedTemplate || ""}
										onValueChange={(value) => {
											setSelectedTemplate(value as TemplateType);
										}}
										className="flex flex-col space-y-2"
										disabled={
											createRepoMutation.isPending ||
											createProjectMutation.isPending
										}
									>
										<div className="flex items-start space-x-3 space-y-0">
											<RadioGroupItem
												value="nextjs"
												id="dialog-template-nextjs"
											/>
											<div className="space-y-1 leading-none">
												<Label
													htmlFor="dialog-template-nextjs"
													className="cursor-pointer font-medium"
												>
													Next.js
												</Label>
												<p className="text-sm text-muted-foreground">
													Full-stack React framework with SSR support
												</p>
											</div>
										</div>
										<div className="flex items-start space-x-3 space-y-0">
											<RadioGroupItem
												value="worker"
												id="dialog-template-worker"
											/>
											<div className="space-y-1 leading-none">
												<Label
													htmlFor="dialog-template-worker"
													className="cursor-pointer font-medium"
												>
													Worker
												</Label>
												<p className="text-sm text-muted-foreground">
													Lightweight edge worker for APIs and serverless
													functions
												</p>
											</div>
										</div>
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
										disabled={
											createRepoMutation.isPending ||
											createProjectMutation.isPending
										}
										className="rounded"
									/>
									<Label htmlFor="private-repo">Make repository private</Label>
								</div>
							</div>
						)}
					</div>

					<DialogFooter className="pt-4 border-t mt-4">
						<div className="flex items-center justify-between w-full">
							{!isPloySource &&
								user?.hasGitHubAccount &&
								!monorepoRepository && (
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={() =>
											window.open(getGitHubAppInstallUrl(), "_blank")
										}
										className="text-muted-foreground hover:text-foreground"
									>
										<Settings className="mr-2 h-4 w-4" />
										Configure GitHub App
									</Button>
								)}
							<div className="flex gap-2 ml-auto">
								{isPloySource || !user?.hasGitHubAccount ? (
									<Button
										type="button"
										variant="ghost"
										onClick={() => {
											setIsOpen(false);
										}}
									>
										Cancel
									</Button>
								) : monorepoRepository ? null : isCreatingNewRepo ? (
									<>
										<Button
											type="button"
											variant="ghost"
											onClick={() => {
												setIsCreatingNewRepo(false);
												setNewRepoData({
													name: "",
													description: "",
													private: false,
												});
												setSelectedTemplate("nextjs");
											}}
											disabled={
												createRepoMutation.isPending ||
												createProjectMutation.isPending
											}
										>
											Back
										</Button>
										<Button
											onClick={() => void handleCreateNewRepo()}
											disabled={
												createRepoMutation.isPending ||
												createProjectMutation.isPending ||
												!newRepoData.name.trim()
											}
										>
											{createRepoMutation.isPending ||
											createProjectMutation.isPending ? (
												<>
													<Loader2 className="mr-2 h-4 w-4 animate-spin" />
													Creating...
												</>
											) : (
												"Create Repository & Project"
											)}
										</Button>
									</>
								) : (
									<Button
										type="button"
										variant="ghost"
										onClick={() => {
											setIsOpen(false);
											setSelectedRepository(null);
										}}
										disabled={createProjectMutation.isPending}
									>
										Cancel
									</Button>
								)}
							</div>
						</div>
					</DialogFooter>
				</div>
			</DialogContent>
		</Dialog>
	);
}
