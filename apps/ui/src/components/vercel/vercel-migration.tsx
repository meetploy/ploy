"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	AlertTriangle,
	ArrowRight,
	CheckCircle2,
	ExternalLink,
	Github,
	KeyRound,
	Loader2,
	Rocket,
	Search,
	Triangle,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useAnalytics } from "@/lib/analytics";
import { useApi } from "@/lib/fetch-client";

import {
	Badge,
	Button,
	GlassContainer,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

type ListResponse =
	paths["/vercel/projects"]["post"]["responses"][200]["content"]["application/json"];
type MigrateResponse =
	paths["/vercel/migrate"]["post"]["responses"][201]["content"]["application/json"];

type VercelProject = ListResponse["projects"][number];

const PERSONAL_SCOPE = "personal";

const TOKEN_URL = "https://vercel.com/account/tokens";

function SupportBadge({ project }: { project: VercelProject }) {
	if (project.support === "dynamic") {
		return <Badge variant="default">{project.frameworkLabel}</Badge>;
	}
	if (project.support === "static") {
		return <Badge variant="secondary">{project.frameworkLabel} · static</Badge>;
	}
	return (
		<Badge variant="destructive">{project.frameworkLabel} · limited</Badge>
	);
}

interface Props {
	orgId: string;
}

export function VercelMigration({ orgId }: Props) {
	const api = useApi();
	const queryClient = useQueryClient();
	const { capture } = useAnalytics();

	const [token, setToken] = useState("");
	const [scope, setScope] = useState(PERSONAL_SCOPE);
	const [connection, setConnection] = useState<ListResponse | null>(null);
	const [importEnv, setImportEnv] = useState(true);
	const [search, setSearch] = useState("");
	const [migratingId, setMigratingId] = useState<string | null>(null);
	const [result, setResult] = useState<MigrateResponse | null>(null);

	const listProjects = api.useMutation("post", "/vercel/projects");
	const migrateProject = api.useMutation("post", "/vercel/migrate");

	const teamId = scope === PERSONAL_SCOPE ? null : scope;

	const connect = async (nextScope: string) => {
		try {
			const data = await listProjects.mutateAsync({
				body: {
					token,
					teamId: nextScope === PERSONAL_SCOPE ? null : nextScope,
					organizationId: orgId,
				},
			});
			setConnection(data);
			setResult(null);
			capture("vercel_account_connected", {
				project_count: data.projects.length,
				team_count: data.teams.length,
			});
		} catch (error) {
			toast({
				title: "Could not read your Vercel projects",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		}
	};

	const migrate = async (project: VercelProject) => {
		setMigratingId(project.id);
		capture("vercel_migration_started", {
			framework: project.framework ?? "unknown",
			support: project.support,
		});

		try {
			const data = await migrateProject.mutateAsync({
				body: {
					token,
					teamId,
					organizationId: orgId,
					vercelProjectId: project.id,
					importEnvironmentVariables: importEnv,
				},
			});

			setResult(data);
			capture("vercel_migration_completed", {
				framework: project.framework ?? "unknown",
				project_id: data.project.id,
				environment_variables_imported:
					data.summary.environmentVariablesImported,
			});

			await queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/orgs/{id}/projects", {
					params: { path: { id: orgId } },
				}).queryKey,
			});

			toast({
				title: `${data.project.name} migrated`,
				description: "Ploy is building your first deployment now.",
			});
		} catch (error) {
			capture("vercel_migration_failed", {
				framework: project.framework ?? "unknown",
				error_message:
					error instanceof Error ? error.message : "Unknown error occurred",
			});
			toast({
				title: "Migration failed",
				description:
					error instanceof Error ? error.message : "Unknown error occurred",
				variant: "destructive",
			});
		} finally {
			setMigratingId(null);
		}
	};

	if (result) {
		return (
			<MigrationResult
				orgId={orgId}
				result={result}
				onMigrateAnother={() => {
					setResult(null);
				}}
			/>
		);
	}

	if (!connection) {
		return (
			<GlassContainer rounded="2xl" shadow="lg" className="p-8 max-w-2xl">
				<div className="flex items-center gap-3 mb-2">
					<div className="w-10 h-10 rounded-xl bg-gray-100 dark:bg-white/[0.06] flex items-center justify-center">
						<Triangle className="w-5 h-5 fill-current" />
					</div>
					<div>
						<h2 className="text-lg font-semibold">Connect Vercel</h2>
						<p className="text-sm text-muted-foreground">
							Ploy reads your projects to import their settings.
						</p>
					</div>
				</div>

				<form
					className="space-y-4 mt-6"
					onSubmit={(event) => {
						event.preventDefault();
						void connect(scope);
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="vercel-token">Vercel access token</Label>
						<Input
							id="vercel-token"
							type="password"
							autoComplete="off"
							placeholder="vercel_..."
							value={token}
							onChange={(event) => {
								setToken(event.target.value);
							}}
							disabled={listProjects.isPending}
						/>
						<p className="text-xs text-muted-foreground flex items-center gap-1">
							<KeyRound className="w-3 h-3" />
							The token stays in this browser tab — Ploy never stores it. Create
							one at{" "}
							<a
								href={TOKEN_URL}
								target="_blank"
								rel="noreferrer"
								className="underline hover:text-foreground"
							>
								vercel.com/account/tokens
							</a>
							.
						</p>
					</div>

					<Button
						type="submit"
						variant="primary"
						disabled={!token.trim() || listProjects.isPending}
					>
						{listProjects.isPending ? (
							<>
								<Loader2 className="w-4 h-4 animate-spin" />
								Reading projects…
							</>
						) : (
							<>
								Continue
								<ArrowRight className="w-4 h-4" />
							</>
						)}
					</Button>
				</form>
			</GlassContainer>
		);
	}

	const query = search.trim().toLowerCase();
	const visibleProjects = query
		? connection.projects.filter(
				(project) =>
					project.name.toLowerCase().includes(query) ||
					project.repository?.fullName.toLowerCase().includes(query),
			)
		: connection.projects;

	return (
		<div className="space-y-6">
			<GlassContainer rounded="2xl" shadow="md" className="p-5">
				<div className="flex flex-col sm:flex-row sm:items-center gap-4 sm:justify-between">
					<div>
						<p className="text-sm font-medium">
							Connected as {connection.account.username}
						</p>
						<p className="text-xs text-muted-foreground">
							{connection.projects.length} project
							{connection.projects.length === 1 ? "" : "s"} found
						</p>
					</div>

					<div className="flex items-center gap-3">
						{connection.teams.length > 0 && (
							<Select
								value={scope}
								onValueChange={(value) => {
									setScope(value);
									void connect(value);
								}}
							>
								<SelectTrigger className="w-[220px]">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value={PERSONAL_SCOPE}>
										{connection.account.username} (personal)
									</SelectItem>
									{connection.teams.map((team) => (
										<SelectItem key={team.id} value={team.id}>
											{team.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						)}

						<div className="flex items-center gap-2">
							<Switch
								id="import-env"
								checked={importEnv}
								onCheckedChange={setImportEnv}
							/>
							<Label htmlFor="import-env" className="text-sm">
								Import env vars
							</Label>
						</div>
					</div>
				</div>
			</GlassContainer>

			<div className="relative">
				<Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
				<Input
					id="vercel-project-search"
					aria-label="Search Vercel projects"
					placeholder="Search projects…"
					className="pl-9"
					value={search}
					onChange={(event) => {
						setSearch(event.target.value);
					}}
				/>
			</div>

			{visibleProjects.length === 0 ? (
				<GlassContainer
					rounded="2xl"
					shadow="md"
					className="p-8 text-center text-sm text-muted-foreground"
				>
					{connection.projects.length === 0
						? "No projects in this Vercel scope."
						: "No projects match your search."}
				</GlassContainer>
			) : (
				<div className="space-y-3">
					{visibleProjects.map((project) => (
						<GlassContainer
							key={project.id}
							rounded="2xl"
							shadow="md"
							className="p-5"
						>
							<div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
								<div className="min-w-0">
									<div className="flex items-center gap-2 flex-wrap">
										<h3 className="font-semibold truncate">{project.name}</h3>
										<SupportBadge project={project} />
									</div>
									{project.repository && (
										<p className="text-sm text-muted-foreground flex items-center gap-1.5 mt-1">
											<Github className="w-3.5 h-3.5" />
											{project.repository.fullName}
											{project.rootDirectory
												? ` · ${project.rootDirectory}`
												: ""}
										</p>
									)}
									{project.blocker && (
										<p className="text-sm text-amber-600 dark:text-amber-500 flex items-start gap-1.5 mt-2">
											<AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
											{project.blocker}
										</p>
									)}
									{!project.blocker && project.support === "unsupported" && (
										<p className="text-sm text-amber-600 dark:text-amber-500 flex items-start gap-1.5 mt-2">
											<AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
											{project.note}
										</p>
									)}
								</div>

								<div className="shrink-0">
									{project.existingProjectId ? (
										<Button
											variant="outline"
											render={
												<Link
													prefetch={true}
													href={`/dashboard/${orgId}/${project.existingProjectId}`}
												/>
											}
										>
											Already on Ploy
											<ArrowRight className="w-4 h-4" />
										</Button>
									) : (
										<Button
											variant="primary"
											disabled={
												Boolean(project.blocker) || migratingId !== null
											}
											onClick={() => void migrate(project)}
										>
											{migratingId === project.id ? (
												<>
													<Loader2 className="w-4 h-4 animate-spin" />
													Migrating…
												</>
											) : (
												<>
													<Rocket className="w-4 h-4" />
													Migrate
												</>
											)}
										</Button>
									)}
								</div>
							</div>
						</GlassContainer>
					))}
				</div>
			)}
		</div>
	);
}

function MigrationResult({
	orgId,
	result,
	onMigrateAnother,
}: {
	orgId: string;
	result: MigrateResponse;
	onMigrateAnother: () => void;
}) {
	const { summary } = result;

	return (
		<div className="space-y-6 max-w-3xl">
			<GlassContainer rounded="2xl" shadow="lg" className="p-8">
				<div className="flex items-start gap-3">
					<CheckCircle2 className="w-6 h-6 text-emerald-500 shrink-0 mt-0.5" />
					<div className="min-w-0">
						<h2 className="text-lg font-semibold">
							{result.project.name} is on Ploy
						</h2>
						<p className="text-sm text-muted-foreground mt-1">
							Ploy connected {summary.repository} and started the first
							deployment. Every push to your default branch deploys from now on.
						</p>
					</div>
				</div>

				<dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2 mt-6 text-sm">
					<div>
						<dt className="text-muted-foreground">Framework</dt>
						<dd className="font-medium">{summary.framework}</dd>
					</div>
					<div>
						<dt className="text-muted-foreground">Project kind</dt>
						<dd className="font-medium capitalize">{result.project.kind}</dd>
					</div>
					<div>
						<dt className="text-muted-foreground">Environment variables</dt>
						<dd className="font-medium">
							{summary.environmentVariablesImported} imported
						</dd>
					</div>
					<div>
						<dt className="text-muted-foreground">Root directory</dt>
						<dd className="font-medium">
							{summary.baseDirectory ?? "Repo root"}
						</dd>
					</div>
					{summary.buildCommand && (
						<div className="sm:col-span-2">
							<dt className="text-muted-foreground">Build command</dt>
							<dd className="font-medium font-mono text-xs">
								{summary.buildCommand}
							</dd>
						</div>
					)}
				</dl>

				<div className="flex flex-wrap gap-3 mt-8">
					<Button
						variant="primary"
						render={
							<Link
								prefetch={true}
								href={`/dashboard/${orgId}/${result.project.id}`}
							/>
						}
					>
						View deployment
						<ArrowRight className="w-4 h-4" />
					</Button>
					<Button variant="outline" onClick={onMigrateAnother}>
						Migrate another project
					</Button>
				</div>
			</GlassContainer>

			{summary.note && (
				<GlassContainer rounded="2xl" shadow="md" className="p-5">
					<p className="text-sm flex items-start gap-2">
						<AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-500" />
						{summary.note}
					</p>
				</GlassContainer>
			)}

			{summary.environmentVariablesSkipped.length > 0 && (
				<GlassContainer rounded="2xl" shadow="md" className="p-5">
					<h3 className="font-semibold text-sm mb-1">
						{summary.environmentVariablesSkipped.length} variable
						{summary.environmentVariablesSkipped.length === 1 ? "" : "s"} need
						your attention
					</h3>
					<p className="text-xs text-muted-foreground mb-4">
						Ploy imports production values only, and Vercel never hands back
						secrets marked sensitive.
					</p>
					<ul className="space-y-2 text-sm">
						{summary.environmentVariablesSkipped.map((entry) => (
							<li key={entry.key} className="flex flex-wrap gap-x-2">
								<span className="font-mono text-xs bg-gray-100 dark:bg-white/[0.06] px-1.5 py-0.5 rounded">
									{entry.key}
								</span>
								<span className="text-muted-foreground text-xs self-center">
									{entry.reason}
								</span>
							</li>
						))}
					</ul>
					<Button
						variant="outline"
						size="sm"
						className="mt-4"
						render={
							<Link
								prefetch={true}
								href={`/dashboard/${orgId}/${result.project.id}/settings/variables`}
							/>
						}
					>
						Add them in project settings
					</Button>
				</GlassContainer>
			)}

			{summary.domainsToMove.length > 0 && (
				<GlassContainer rounded="2xl" shadow="md" className="p-5">
					<h3 className="font-semibold text-sm mb-1">
						Domains still on Vercel
					</h3>
					<p className="text-xs text-muted-foreground mb-4">
						Add each domain to your Ploy project, then repoint its DNS. Your
						Vercel deployment keeps serving traffic until you do.
					</p>
					<ul className="space-y-1 text-sm">
						{summary.domainsToMove.map((domain) => (
							<li key={domain} className="flex items-center gap-2">
								<ExternalLink className="w-3.5 h-3.5 text-muted-foreground" />
								{domain}
							</li>
						))}
					</ul>
					<Button
						variant="outline"
						size="sm"
						className="mt-4"
						render={
							<Link
								prefetch={true}
								href={`/dashboard/${orgId}/${result.project.id}/settings/domains`}
							/>
						}
					>
						Configure domains
					</Button>
				</GlassContainer>
			)}
		</div>
	);
}
