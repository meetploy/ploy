"use client";

import {
	CheckCircle2,
	ExternalLink,
	Github,
	Loader2,
	LockKeyhole,
	Rocket,
	Triangle,
} from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Separator,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

type Preview =
	paths["/deploy-button/preview"]["get"]["responses"][200]["content"]["application/json"];
type Attempt =
	paths["/deploy-button/attempts/{attemptId}"]["get"]["responses"][200]["content"]["application/json"];
type Organizations =
	paths["/orgs"]["get"]["responses"][200]["content"]["application/json"];

function getErrorMessage(error: unknown): string {
	if (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string"
	) {
		return error.message;
	}
	return "Something went wrong";
}

function getErrorStatus(error: unknown): number | null {
	if (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		typeof error.status === "number"
	) {
		return error.status;
	}
	return null;
}

function PageShell({ children }: { children: ReactNode }) {
	return (
		<main className="min-h-screen bg-muted/20 px-4 py-10 sm:py-16">
			<div className="mx-auto w-full max-w-2xl space-y-6">
				<Link
					href="/"
					className="mx-auto flex w-fit items-center gap-2 text-lg font-semibold"
				>
					<Triangle className="size-5 fill-current" />
					Ploy
				</Link>
				{children}
			</div>
		</main>
	);
}

function LoadingCard({ message }: { message: string }) {
	return (
		<Card>
			<CardContent className="flex items-center justify-center gap-3 py-14 text-sm text-muted-foreground">
				<Loader2 className="size-4 animate-spin" />
				{message}
			</CardContent>
		</Card>
	);
}

function SignInCard({ callbackUrl }: { callbackUrl: string }) {
	return (
		<Card>
			<CardHeader className="text-center">
				<CardTitle>Deploy this template to Ploy</CardTitle>
				<CardDescription>
					Sign in to create your own GitHub repository and deploy it.
				</CardDescription>
			</CardHeader>
			<CardFooter className="justify-center">
				<Button
					render={
						<Link
							href={`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`}
						/>
					}
				>
					<Github className="size-4" />
					Sign in with GitHub
				</Button>
			</CardFooter>
		</Card>
	);
}

function GitHubConnectionCard({ callbackUrl }: { callbackUrl: string }) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Connect GitHub</CardTitle>
				<CardDescription>
					Connect your GitHub account so Ploy can create the repository from
					this template.
				</CardDescription>
			</CardHeader>
			<CardFooter>
				<GitHubReconnectActions
					callbackUrl={callbackUrl}
					accountActionLabel="Connect GitHub"
					showAppAction={false}
				/>
			</CardFooter>
		</Card>
	);
}

interface ConfigurationFormProps {
	preview: Preview;
	organizations: Organizations["organizations"];
	repositoryUrl: string;
	hasExplicitProjectName: boolean;
	onCreated: (attempt: Attempt) => void;
}

function ConfigurationForm({
	preview,
	organizations,
	repositoryUrl,
	hasExplicitProjectName,
	onCreated,
}: ConfigurationFormProps) {
	const api = useApi();
	const { capture } = useAnalytics();
	const [organizationId, setOrganizationId] = useState(
		organizations[0]?.id ?? "",
	);
	const [repositoryName, setRepositoryName] = useState(
		preview.defaults.repositoryName,
	);
	const [projectName, setProjectName] = useState(preview.defaults.projectName);
	const [ployConfigPath, setPloyConfigPath] = useState(
		preview.defaults.ployConfigPath ?? "",
	);
	const [visibility, setVisibility] = useState<"private" | "public">("private");
	const createAttempt = api.useMutation("post", "/deploy-button/attempts");

	const handleCreate = async () => {
		if (!organizationId || !ployConfigPath) {
			return;
		}
		capture("deploy_button_repository_started", {
			source_repository: preview.source.fullName,
		});
		try {
			const attempt = await createAttempt.mutateAsync({
				body: {
					repositoryUrl,
					organizationId,
					repositoryName,
					projectName,
					ployConfigPath,
					visibility,
					environmentKeys: preview.defaults.environmentKeys,
					environmentDescription: preview.defaults.environmentDescription,
					environmentLink: preview.defaults.environmentLink,
				},
			});
			capture("deploy_button_repository_created", {
				source_repository: preview.source.fullName,
				target_repository: attempt.targetRepository,
			});
			onCreated(attempt);
		} catch {
			// The shared mutation error handler displays the API message.
		}
	};

	return (
		<Card>
			<CardHeader>
				<div className="flex items-start gap-3">
					<div className="rounded-md border bg-background p-2">
						<Github className="size-5" />
					</div>
					<div className="min-w-0">
						<CardTitle className="truncate">
							{preview.source.fullName}
						</CardTitle>
						<CardDescription className="mt-1">
							{preview.source.description ?? "GitHub template"}
						</CardDescription>
					</div>
				</div>
			</CardHeader>
			<CardContent className="space-y-5">
				<div className="space-y-2">
					<Label>Ploy organization</Label>
					<Select value={organizationId} onValueChange={setOrganizationId}>
						<SelectTrigger className="w-full">
							<SelectValue placeholder="Select an organization">
								{
									organizations.find(
										(organization) => organization.id === organizationId,
									)?.name
								}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{organizations.map((organization) => (
								<SelectItem key={organization.id} value={organization.id}>
									{organization.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>

				{preview.projects.length > 1 && (
					<div className="space-y-2">
						<Label>Ploy project</Label>
						<Select
							value={ployConfigPath}
							onValueChange={(value) => {
								setPloyConfigPath(value);
								if (!hasExplicitProjectName) {
									const selected = preview.projects.find(
										(project) => project.configPath === value,
									);
									if (selected) {
										setProjectName(selected.name);
									}
								}
							}}
						>
							<SelectTrigger className="w-full">
								<SelectValue placeholder="Select a ploy.yaml" />
							</SelectTrigger>
							<SelectContent>
								{preview.projects.map((project) => (
									<SelectItem
										key={project.configPath}
										value={project.configPath}
									>
										{project.name} · {project.configPath}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				)}

				<div className="grid gap-4 sm:grid-cols-2">
					<div className="space-y-2">
						<Label htmlFor="repository-name">GitHub repository</Label>
						<Input
							id="repository-name"
							value={repositoryName}
							onChange={(event) => setRepositoryName(event.target.value)}
						/>
						<p className="text-xs text-muted-foreground">
							{preview.githubUser.login}/{repositoryName || "repository"}
						</p>
					</div>
					<div className="space-y-2">
						<Label htmlFor="project-name">Ploy project name</Label>
						<Input
							id="project-name"
							value={projectName}
							onChange={(event) => setProjectName(event.target.value)}
						/>
					</div>
				</div>

				<div className="space-y-2">
					<Label>Repository visibility</Label>
					<div className="grid grid-cols-2 gap-3">
						{(["private", "public"] as const).map((value) => (
							<button
								type="button"
								key={value}
								aria-pressed={visibility === value}
								onClick={() => setVisibility(value)}
								className={`rounded-md border p-3 text-left text-sm transition-colors ${
									visibility === value
										? "border-foreground bg-muted"
										: "hover:bg-muted/50"
								}`}
							>
								<span className="font-medium capitalize">{value}</span>
								<span className="mt-1 block text-xs text-muted-foreground">
									{value === "private"
										? "Only you and collaborators can see it"
										: "Anyone can view the source"}
								</span>
							</button>
						))}
					</div>
				</div>

				{preview.defaults.environmentKeys.length > 0 && (
					<Alert>
						<LockKeyhole className="size-4" />
						<AlertTitle>Environment variables required</AlertTitle>
						<AlertDescription>
							You’ll enter {preview.defaults.environmentKeys.join(", ")} after
							the repository is connected. Values never appear in the URL.
						</AlertDescription>
					</Alert>
				)}
			</CardContent>
			<CardFooter className="justify-end">
				<Button
					disabled={
						createAttempt.isPending ||
						!organizationId ||
						!repositoryName.trim() ||
						!projectName.trim() ||
						!ployConfigPath
					}
					onClick={() => void handleCreate()}
				>
					{createAttempt.isPending ? (
						<Loader2 className="size-4 animate-spin" />
					) : (
						<Rocket className="size-4" />
					)}
					Create repository
				</Button>
			</CardFooter>
		</Card>
	);
}

function ReadyAttempt({
	attempt,
	onRefresh,
}: {
	attempt: Attempt;
	onRefresh: () => void;
}) {
	const api = useApi();
	const router = useRouter();
	const { capture } = useAnalytics();
	const [values, setValues] = useState<Record<string, string>>(() =>
		Object.fromEntries(attempt.environmentKeys.map((key) => [key, ""])),
	);
	const deploy = api.useMutation(
		"post",
		"/deploy-button/attempts/{attemptId}/deploy",
	);
	const allValuesPresent = attempt.environmentKeys.every(
		(key) => values[key]?.length > 0,
	);

	const handleDeploy = async () => {
		capture("deploy_button_deployment_started", {
			source_repository: attempt.sourceRepository,
			target_repository: attempt.targetRepository,
		});
		try {
			const result = await deploy.mutateAsync({
				params: { path: { attemptId: attempt.id } },
				body: {
					variables: attempt.environmentKeys.map((key) => ({
						key,
						value: values[key] ?? "",
					})),
				},
			});
			capture("deploy_button_deployment_created", {
				project_id: result.projectId,
				deployment_id: result.deploymentId,
			});
			if (result.projectId && result.deploymentId) {
				router.push(
					`/dashboard/${result.organizationId}/${result.projectId}/deployments/${result.deploymentId}`,
				);
			} else if (result.projectId) {
				router.push(`/dashboard/${result.organizationId}/${result.projectId}`);
			}
		} catch {
			// The shared mutation error handler displays the API message.
			onRefresh();
		}
	};

	return (
		<Card>
			<CardHeader>
				<CardTitle>Ready to deploy</CardTitle>
				<CardDescription>
					{attempt.targetRepository} is connected to Ploy.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				{attempt.environmentKeys.length > 0 && (
					<>
						<div>
							<p className="text-sm font-medium">Environment variables</p>
							{attempt.environmentDescription && (
								<p className="mt-1 text-sm text-muted-foreground">
									{attempt.environmentDescription}
								</p>
							)}
							{attempt.environmentLink && (
								<a
									href={attempt.environmentLink}
									target="_blank"
									rel="noreferrer"
									className="mt-1 inline-flex items-center gap-1 text-sm underline underline-offset-4"
								>
									How to find these values
									<ExternalLink className="size-3" />
								</a>
							)}
						</div>
						<div className="space-y-4">
							{attempt.environmentKeys.map((key) => (
								<div key={key} className="space-y-2">
									<Label htmlFor={`env-${key}`}>{key}</Label>
									<Input
										id={`env-${key}`}
										type="password"
										autoComplete="off"
										value={values[key] ?? ""}
										onChange={(event) =>
											setValues((current) => ({
												...current,
												[key]: event.target.value,
											}))
										}
									/>
								</div>
							))}
						</div>
					</>
				)}
				<Alert>
					<LockKeyhole className="size-4" />
					<AlertDescription>
						Values are stored as secret project variables before the first build
						starts.
					</AlertDescription>
				</Alert>
			</CardContent>
			<CardFooter className="justify-end">
				<Button
					disabled={deploy.isPending || !allValuesPresent}
					onClick={() => void handleDeploy()}
				>
					{deploy.isPending ? (
						<Loader2 className="size-4 animate-spin" />
					) : (
						<Rocket className="size-4" />
					)}
					Deploy to Ploy
				</Button>
			</CardFooter>
		</Card>
	);
}

function AttemptCard({
	attempt,
	onRefresh,
	isRefreshing,
}: {
	attempt: Attempt;
	onRefresh: () => void;
	isRefreshing: boolean;
}) {
	if (attempt.status === "ready") {
		return (
			<ReadyAttempt key={attempt.id} attempt={attempt} onRefresh={onRefresh} />
		);
	}

	if (attempt.status === "completed" && attempt.projectId) {
		return (
			<Card>
				<CardHeader className="text-center">
					<CheckCircle2 className="mx-auto size-10 text-green-600" />
					<CardTitle>Deployment created</CardTitle>
					<CardDescription>
						{attempt.targetRepository} is deploying on Ploy.
					</CardDescription>
				</CardHeader>
				<CardFooter className="justify-center">
					<Button
						render={
							<Link
								href={`/dashboard/${attempt.organizationId}/${attempt.projectId}`}
							/>
						}
					>
						Open project
					</Button>
				</CardFooter>
			</Card>
		);
	}

	if (attempt.status === "failed") {
		return (
			<Alert variant="destructive">
				<AlertTitle>Repository creation failed</AlertTitle>
				<AlertDescription>
					Start again with a different repository name.
				</AlertDescription>
			</Alert>
		);
	}

	if (attempt.status === "awaiting_installation") {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Connect the new repository</CardTitle>
					<CardDescription>
						Give the Ploy GitHub App access to {attempt.targetRepository} so
						pushes can deploy automatically.
					</CardDescription>
				</CardHeader>
				<CardContent>
					<Alert>
						<Github className="size-4" />
						<AlertDescription>
							GitHub opens in a new tab with this repository preselected. This
							page will notice when access is granted.
						</AlertDescription>
					</Alert>
				</CardContent>
				<CardFooter className="flex-wrap justify-end gap-2">
					<Button variant="outline" disabled={isRefreshing} onClick={onRefresh}>
						{isRefreshing && <Loader2 className="size-4 animate-spin" />}
						Check access
					</Button>
					{attempt.installUrl && (
						<Button
							render={
								<a href={attempt.installUrl} target="_blank" rel="noreferrer" />
							}
						>
							Configure GitHub App
							<ExternalLink className="size-4" />
						</Button>
					)}
				</CardFooter>
			</Card>
		);
	}

	return <LoadingCard message="Preparing your deployment…" />;
}

function FinishSetupCard({
	callbackUrl,
	description,
}: {
	callbackUrl: string;
	description: string;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Finish setting up Ploy</CardTitle>
				<CardDescription>{description}</CardDescription>
			</CardHeader>
			<CardFooter>
				<Button
					render={
						<Link
							href={`/onboarding?callbackUrl=${encodeURIComponent(callbackUrl)}`}
						/>
					}
				>
					Continue setup
				</Button>
			</CardFooter>
		</Card>
	);
}

export function DeployButtonClient() {
	const api = useApi();
	const router = useRouter();
	const searchParams = useSearchParams();
	const repositoryUrl = searchParams.get("repository-url") ?? "";
	const attemptId = searchParams.get("attempt") ?? "";
	const currentUrl = `/new/clone?${searchParams.toString()}`;

	const {
		data: userData,
		isLoading: isUserLoading,
		error: userError,
	} = api.useQuery("get", "/user/me", {});
	const isAuthenticated = !!userData?.user;
	const { data: organizationsData, isLoading: organizationsLoading } =
		api.useQuery("get", "/orgs", {}, { enabled: isAuthenticated });
	const previewQuery = api.useQuery(
		"get",
		"/deploy-button/preview",
		{
			params: {
				query: {
					"repository-url": repositoryUrl,
					"project-name": searchParams.get("project-name") ?? undefined,
					"repository-name": searchParams.get("repository-name") ?? undefined,
					"ploy-config": searchParams.get("ploy-config") ?? undefined,
					env: searchParams.get("env") ?? undefined,
					envDescription: searchParams.get("envDescription") ?? undefined,
					envLink: searchParams.get("envLink") ?? undefined,
				},
			},
		},
		{ enabled: isAuthenticated && !!repositoryUrl && !attemptId },
	);
	const attemptQuery = api.useQuery(
		"get",
		"/deploy-button/attempts/{attemptId}",
		{ params: { path: { attemptId } } },
		{
			enabled: isAuthenticated && !!attemptId,
			refetchInterval: (query) => {
				const status = query.state.data?.status;
				return status === "creating_repository" ||
					status === "awaiting_installation" ||
					status === "deploying"
					? 2000
					: false;
			},
		},
	);

	let content: ReactNode;
	if (!repositoryUrl && !attemptId) {
		content = (
			<Alert variant="destructive">
				<AlertTitle>Missing template repository</AlertTitle>
				<AlertDescription>
					This link needs a repository-url pointing to a public GitHub template.
				</AlertDescription>
			</Alert>
		);
	} else if (isUserLoading) {
		content = <LoadingCard message="Checking your Ploy account…" />;
	} else if (!isAuthenticated || userError) {
		content = <SignInCard callbackUrl={currentUrl} />;
	} else if (userData.user.paymentMethodRequired) {
		content = (
			<FinishSetupCard
				callbackUrl={currentUrl}
				description="Start your free trial or redeem an invite code before deploying this template."
			/>
		);
	} else if (attemptId) {
		content = attemptQuery.isLoading ? (
			<LoadingCard message="Loading your deployment…" />
		) : attemptQuery.error || !attemptQuery.data ? (
			<Alert variant="destructive">
				<AlertTitle>Couldn’t load this deployment</AlertTitle>
				<AlertDescription>
					{getErrorMessage(attemptQuery.error)}
				</AlertDescription>
			</Alert>
		) : (
			<AttemptCard
				attempt={attemptQuery.data}
				onRefresh={() => void attemptQuery.refetch()}
				isRefreshing={attemptQuery.isFetching}
			/>
		);
	} else if (previewQuery.isLoading || organizationsLoading) {
		content = <LoadingCard message="Inspecting the GitHub template…" />;
	} else if (getErrorStatus(previewQuery.error) === 401) {
		content = <GitHubConnectionCard callbackUrl={currentUrl} />;
	} else if (previewQuery.error || !previewQuery.data) {
		content = (
			<Alert variant="destructive">
				<AlertTitle>This template can’t be deployed yet</AlertTitle>
				<AlertDescription>
					{getErrorMessage(previewQuery.error)}
				</AlertDescription>
			</Alert>
		);
	} else if (!organizationsData?.organizations.length) {
		content = (
			<FinishSetupCard
				callbackUrl={currentUrl}
				description="Create or join an organization before deploying this template."
			/>
		);
	} else {
		content = (
			<ConfigurationForm
				key={`${previewQuery.data.source.fullName}:${previewQuery.data.defaults.ployConfigPath ?? "choose"}`}
				preview={previewQuery.data}
				organizations={organizationsData.organizations}
				repositoryUrl={repositoryUrl}
				hasExplicitProjectName={searchParams.has("project-name")}
				onCreated={(attempt) =>
					router.replace(`/new/clone?attempt=${encodeURIComponent(attempt.id)}`)
				}
			/>
		);
	}

	return (
		<PageShell>
			<div className="space-y-2 text-center">
				<h1 className="text-3xl font-semibold tracking-tight">
					Deploy to Ploy
				</h1>
				<p className="text-muted-foreground">
					Create your repository, configure secrets, and ship.
				</p>
			</div>
			<Separator />
			{content}
		</PageShell>
	);
}
