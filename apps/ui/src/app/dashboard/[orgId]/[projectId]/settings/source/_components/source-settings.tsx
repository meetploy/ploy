"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	ArrowRightLeft,
	CheckCircle2,
	GitBranch,
	Github,
	Loader2,
	RefreshCw,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import { PushInstructionsPanel } from "@/components/repository/push-instructions-panel";
import { RepositoryProviderBadge } from "@/components/repository/repository-provider-badge";
import { toast } from "@/components/ui/use-toast";
import { useUser } from "@/hooks/useUser";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	canManageOrganization,
	getRepositoryWebUrl,
	isPloyRepository,
	toRepoSlug,
} from "@meetploy/shared";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Label,
} from "@meetploy/storybook";

import { SourceMoveConfirmDialog } from "./source-move-confirm-dialog";

import type { ReactNode } from "react";

type MoveKind = "move-to-ploy" | "move-to-github" | "enable-github-sync";

const MIGRATION_LABELS: Record<string, string> = {
	github_to_ploy: "Moving to Ploy Git",
	ploy_to_github: "Moving to GitHub",
	enable_github_sync: "Setting up GitHub sync",
};

function errorMessage(error: unknown): string {
	if (error && typeof error === "object" && "message" in error) {
		return String(error.message);
	}
	return "Unknown error occurred";
}

export function SourceSettings({
	projectId,
	defaultBranchCard,
}: {
	orgId: string;
	projectId: string;
	defaultBranchCard: ReactNode;
}) {
	const api = useApi();
	const router = useRouter();
	const queryClient = useQueryClient();
	const { user } = useUser();
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const [openMove, setOpenMove] = useState<MoveKind | null>(null);
	const [ployName, setPloyName] = useState("");
	const [githubName, setGithubName] = useState("");
	const [githubPrivate, setGithubPrivate] = useState(true);
	const watchedMigration = useRef<string | null>(null);

	const sourceQuery = api.useQuery(
		"get",
		"/projects/{id}/source",
		{ params: { path: { id: projectId } } },
		{
			refetchInterval: (query) =>
				query.state.data?.activeMigration ? 3000 : false,
		},
	);
	const source = sourceQuery.data;

	const moveToPloy = api.useMutation(
		"post",
		"/projects/{id}/source/move-to-ploy",
	);
	const moveToGithub = api.useMutation(
		"post",
		"/projects/{id}/source/move-to-github",
	);
	const enableSync = api.useMutation(
		"post",
		"/projects/{id}/source/enable-github-sync",
	);

	if (source?.activeMigration) {
		watchedMigration.current = source.activeMigration.id;
	} else if (
		watchedMigration.current &&
		source?.lastMigration?.id === watchedMigration.current
	) {
		const finished = source.lastMigration;
		watchedMigration.current = null;
		if (finished.status === "success") {
			toast({
				title: "Source moved",
				description: "New pushes now deploy from the new repository.",
			});
			void queryClient.invalidateQueries();
			router.refresh();
		} else {
			toast({
				title: "The move failed",
				description: finished.errorMessage ?? "The project was not changed.",
				variant: "destructive",
			});
		}
	}

	if (sourceQuery.isLoading || !source) {
		return (
			<div className="flex items-center gap-2 text-sm text-muted-foreground">
				<Loader2 className="h-4 w-4 animate-spin" />
				Loading source…
			</div>
		);
	}

	const repository = source.repository;
	const isPloy = isPloyRepository(repository);
	const webUrl = getRepositoryWebUrl(repository);
	const busy =
		moveToPloy.isPending || moveToGithub.isPending || enableSync.isPending;

	const startMove = async (kind: MoveKind) => {
		try {
			if (kind === "move-to-ploy") {
				await moveToPloy.mutateAsync({
					params: { path: { id: projectId } },
					body: {
						confirm: "MOVE",
						...(ployName.trim() ? { name: ployName.trim() } : {}),
					},
				});
			} else if (kind === "enable-github-sync") {
				await enableSync.mutateAsync({
					params: { path: { id: projectId } },
					body: {
						confirm: "MOVE",
						...(ployName.trim() ? { name: ployName.trim() } : {}),
					},
				});
			} else {
				await moveToGithub.mutateAsync({
					params: { path: { id: projectId } },
					body: {
						confirm: "MOVE",
						target: {
							createNew: {
								name: githubName.trim() || (repository?.name ?? "app"),
								private: githubPrivate,
							},
						},
					},
				});
			}
			setOpenMove(null);
			await sourceQuery.refetch();
		} catch (error) {
			toast({
				title: "Could not start the move",
				description: errorMessage(error),
				variant: "destructive",
			});
		}
	};

	const active = source.activeMigration;

	return (
		<div className="space-y-6">
			<Card>
				<CardHeader>
					<CardTitle>Repository</CardTitle>
					<CardDescription>Where this project's code lives</CardDescription>
				</CardHeader>
				<CardContent className="space-y-3">
					{repository ? (
						<>
							<div className="flex flex-wrap items-center gap-3">
								<RepositoryProviderBadge repository={repository} />
								{webUrl ? (
									<a
										href={webUrl}
										target="_blank"
										rel="noopener noreferrer"
										className="font-mono text-sm hover:underline"
									>
										{repository.fullName}
									</a>
								) : (
									<span className="font-mono text-sm">{repository.name}</span>
								)}
							</div>
							{repository.storageUpstream ? (
								<p className="flex items-center gap-2 text-sm text-muted-foreground">
									<RefreshCw className="h-4 w-4" />
									Mirrors GitHub {repository.storageUpstream.owner}/
									{repository.storageUpstream.name}
									{repository.storageSyncStatus
										? ` · ${repository.storageSyncStatus}`
										: ""}
								</p>
							) : null}
							{isPloy && !source.hasCommits ? (
								<p className="text-sm text-muted-foreground">
									Nothing has been pushed yet.
								</p>
							) : null}
						</>
					) : (
						<p className="text-sm text-muted-foreground">
							No repository is connected to this project.
						</p>
					)}
				</CardContent>
			</Card>

			{defaultBranchCard}

			{isPloy && repository ? (
				<Card>
					<CardHeader>
						<CardTitle>Push URL</CardTitle>
						<CardDescription>
							Mint a short-lived git remote URL to push to this repository
						</CardDescription>
					</CardHeader>
					<CardContent>
						<PushInstructionsPanel
							repositoryId={repository.id}
							defaultBranch={repository.defaultBranch}
							projectId={projectId}
						/>
					</CardContent>
				</Card>
			) : null}

			{active ? (
				<Alert>
					<Loader2 className="h-4 w-4 animate-spin" />
					<AlertTitle>{MIGRATION_LABELS[active.kind] ?? "Moving"}…</AlertTitle>
					<AlertDescription>
						Copying every branch and tag. The project keeps deploying from its
						current repository until the move finishes.
					</AlertDescription>
				</Alert>
			) : source.lastMigration?.status === "failure" ? (
				<Alert variant="destructive">
					<AlertTriangle className="h-4 w-4" />
					<AlertTitle>The last move failed</AlertTitle>
					<AlertDescription>
						{source.lastMigration.errorMessage ??
							"The project was not changed."}
					</AlertDescription>
				</Alert>
			) : source.lastMigration?.status === "success" ? (
				<Alert>
					<CheckCircle2 className="h-4 w-4" />
					<AlertTitle>Source moved</AlertTitle>
					<AlertDescription>
						The project deploys from its new repository.
					</AlertDescription>
				</Alert>
			) : null}

			{canManage ? (
				<>
					{source.canMoveToPloy ? (
						<Card>
							<CardHeader>
								<CardTitle className="flex items-center gap-2">
									<ArrowRightLeft className="h-4 w-4" />
									Move to Ploy Git
								</CardTitle>
								<CardDescription>
									Copy the full history into a Ploy Git repository and deploy
									from it. GitHub is no longer needed for this project.
								</CardDescription>
							</CardHeader>
							<CardContent className="space-y-3">
								<div className="max-w-sm space-y-2">
									<Label htmlFor="move-ploy-name">Repository name</Label>
									<Input
										id="move-ploy-name"
										placeholder={toRepoSlug(repository?.name ?? "") || "my-app"}
										value={ployName}
										onChange={(event) => {
											setPloyName(event.target.value.toLowerCase());
										}}
									/>
								</div>
								<Button
									onClick={() => {
										setOpenMove("move-to-ploy");
									}}
									disabled={!!active || busy}
								>
									<GitBranch className="mr-2 h-4 w-4" />
									Move to Ploy Git
								</Button>
							</CardContent>
						</Card>
					) : null}

					{source.canEnableGithubSync ? (
						<Card>
							<CardHeader>
								<CardTitle className="flex items-center gap-2">
									<RefreshCw className="h-4 w-4" />
									Mirror GitHub with Ploy Git
								</CardTitle>
								<CardDescription>
									Keep GitHub as the source of truth and deploy from a Ploy Git
									mirror that follows it.
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Button
									variant="outline"
									onClick={() => {
										setOpenMove("enable-github-sync");
									}}
									disabled={!!active || busy}
								>
									Enable GitHub sync
								</Button>
							</CardContent>
						</Card>
					) : null}

					{source.canMoveToGithub ? (
						<Card>
							<CardHeader>
								<CardTitle className="flex items-center gap-2">
									<Github className="h-4 w-4" />
									Move to GitHub
								</CardTitle>
								<CardDescription>
									Create a new GitHub repository with the full history and
									deploy from it.
								</CardDescription>
							</CardHeader>
							<CardContent className="space-y-3">
								{user?.hasGitHubAccount ? (
									<>
										<div className="max-w-sm space-y-2">
											<Label htmlFor="move-github-name">
												New GitHub repository
											</Label>
											<Input
												id="move-github-name"
												placeholder={repository?.name ?? "my-app"}
												value={githubName}
												onChange={(event) => {
													setGithubName(event.target.value);
												}}
											/>
										</div>
										<label className="flex items-center gap-2 text-sm">
											<input
												type="checkbox"
												checked={githubPrivate}
												onChange={(event) => {
													setGithubPrivate(event.target.checked);
												}}
												className="rounded"
											/>
											Private repository
										</label>
										<Button
											onClick={() => {
												setOpenMove("move-to-github");
											}}
											disabled={!!active || busy}
										>
											<Github className="mr-2 h-4 w-4" />
											Move to GitHub
										</Button>
									</>
								) : (
									<div className="space-y-2">
										<p className="text-sm text-muted-foreground">
											Connect your GitHub account to move this project.
										</p>
										<GitHubReconnectActions
											accountActionLabel="Connect GitHub"
											showAppAction={false}
										/>
									</div>
								)}
							</CardContent>
						</Card>
					) : null}
				</>
			) : (
				<p className="text-sm text-muted-foreground">
					Only organization owners and admins can move a project's source.
				</p>
			)}

			<SourceMoveConfirmDialog
				open={openMove !== null}
				onOpenChange={(open) => {
					if (!open) {
						setOpenMove(null);
					}
				}}
				title={
					openMove === "move-to-github"
						? "Move this project to GitHub?"
						: openMove === "enable-github-sync"
							? "Mirror GitHub with Ploy Git?"
							: "Move this project to Ploy Git?"
				}
				description={
					openMove === "enable-github-sync"
						? "A Ploy Git mirror of the GitHub repository is created. Once the first sync finishes, the project deploys from the mirror."
						: "Every branch and tag is copied to the new repository. When the copy finishes, the project deploys from the new repository and pushes to the old one no longer deploy."
				}
				confirmLabel="Start move"
				isPending={busy}
				onConfirm={() => {
					if (openMove) {
						void startMove(openMove);
					}
				}}
			/>
		</div>
	);
}
