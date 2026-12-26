"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Clock, Play } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";
import { toast } from "sonner";

import {
	CronExecutionsTable,
	CronsEmptyState,
	type CronExecution,
} from "@/components/crons";
import { OrganizationLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Card,
	CardDescription,
	CardHeader,
	CardTitle,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type BindingsResponse =
	paths["/orgs/{id}/cron-bindings"]["get"]["responses"][200]["content"]["application/json"];

interface CronBinding {
	id: string;
	bindingName: string;
	cronExpression: string;
	deploymentHost: string | null;
	projectId: string;
	projectName: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialBindingsData: BindingsResponse | null;
}

const PAGE_SIZE = 20;

const STATUS_OPTIONS = [
	{ value: "all", label: "All statuses" },
	{ value: "running", label: "Running" },
	{ value: "completed", label: "Completed" },
	{ value: "failed", label: "Failed" },
] as const;

const SINCE_OPTIONS = [
	{ value: "all", label: "All time" },
	{ value: "1h", label: "Last hour" },
	{ value: "24h", label: "Last 24 hours" },
	{ value: "7d", label: "Last 7 days" },
	{ value: "30d", label: "Last 30 days" },
] as const;

export function OrganizationCronsClient({
	orgId,
	initialProjectsData,
	initialBindingsData,
}: Props) {
	const api = useApi();
	const queryClient = useQueryClient();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");

	const [selectedBindingId, setSelectedBindingId] = useState<string | null>(
		null,
	);
	const [statusFilter, setStatusFilter] = useState<
		"all" | "running" | "completed" | "failed"
	>("all");
	const [sinceFilter, setSinceFilter] = useState("all");
	const [page, setPage] = useState(0);

	const offset = page * PAGE_SIZE;

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
			setSelectedBindingId(null);
			setPage(0);
		},
		[searchParams, router, pathname],
	);

	const { data: projectsData, isLoading: isLoadingProjects } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: orgId,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: initialProjectsData ?? undefined,
		},
	);

	const projects = useMemo(
		() => projectsData?.projects ?? [],
		[projectsData?.projects],
	);

	const selectedProjectId = useMemo(() => {
		if (projectIdParam === "all") {
			return "all";
		}
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return "all";
	}, [projects, projectIdParam]);

	// The server prefetches cron bindings for the default "all projects" view.
	// Seed the query with that data only when the current query matches the
	// prefetched defaults; project-filtered queries fetch fresh on the client.
	const isDefaultBindingsQuery = selectedProjectId === "all";

	const { data: bindingsData, isLoading: isLoadingBindings } = api.useQuery(
		"get",
		"/orgs/{id}/cron-bindings",
		{
			params: {
				path: {
					id: orgId,
				},
				query: {
					projectId:
						selectedProjectId !== "all" ? selectedProjectId : undefined,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: isDefaultBindingsQuery
				? (initialBindingsData ?? undefined)
				: undefined,
		},
	);

	const bindings = useMemo(
		() => (bindingsData?.bindings as CronBinding[]) ?? [],
		[bindingsData?.bindings],
	);

	const currentBindingId = useMemo(() => {
		if (selectedBindingId && bindings.some((b) => b.id === selectedBindingId)) {
			return selectedBindingId;
		}
		return bindings[0]?.id ?? null;
	}, [bindings, selectedBindingId]);

	const currentBinding = bindings.find((b) => b.id === currentBindingId);

	const executionsQueryParams = {
		params: {
			path: { id: orgId, bindingId: currentBindingId ?? "" },
			query: {
				limit: String(PAGE_SIZE),
				offset: String(offset),
				...(statusFilter !== "all" ? { status: statusFilter } : {}),
				...(sinceFilter !== "all" ? { since: sinceFilter } : {}),
			},
		},
	};

	const { data: executionsData, isLoading: executionsLoading } = api.useQuery(
		"get",
		"/orgs/{id}/crons/{bindingId}/executions",
		executionsQueryParams,
		{
			enabled: !!orgId && !!currentBindingId,
			refetchInterval: 5000,
		},
	);

	const triggerMutation = api.useMutation(
		"post",
		"/orgs/{id}/crons/{bindingId}/trigger",
		{
			onSuccess: (data) => {
				const queryKey = api.queryOptions(
					"get",
					"/orgs/{id}/crons/{bindingId}/executions",
					executionsQueryParams,
				).queryKey;
				void queryClient.invalidateQueries({ queryKey });
				if (data.execution.status === "failed") {
					toast.error(data.execution.errorMessage ?? "Cron execution failed");
				} else {
					toast.success("Cron triggered");
				}
			},
			onError: (err: { message?: string }) => {
				toast.error(err.message ?? "Failed to trigger cron");
			},
		},
	);

	const hasMore = executionsData?.hasMore ?? false;
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);

	const projectSelector = (
		<div className="flex items-center gap-2">
			<span className="text-sm text-muted-foreground">Project:</span>
			<Select
				value={selectedProjectId ?? "all"}
				onValueChange={updateProjectQueryParam}
			>
				<SelectTrigger className="w-[200px]">
					<SelectValue placeholder="Select project" />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="all">All Projects</SelectItem>
					{projects.map((project) => (
						<SelectItem key={project.id} value={project.id}>
							{project.name}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);

	if (isLoadingProjects || isLoadingBindings) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Crons</h2>
					<div className="text-center py-8 text-muted-foreground">
						Loading...
					</div>
				</div>
			</div>
		);
	}

	if (projects.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Crons</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Clock className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using crons.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (bindings.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Crons</h2>
						{projectSelector}
					</div>
					<CronsEmptyState
						title="No Cron Bindings Configured"
						description={
							selectedProject
								? `The project "${selectedProject.name}" does not have any cron bindings configured.`
								: "No cron bindings found in this organization."
						}
					/>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
					<div>
						<h2 className="text-3xl font-bold tracking-tight mb-1">Crons</h2>
						{currentBinding && (
							<div className="text-sm text-muted-foreground">
								{currentBinding.projectName} · {currentBinding.bindingName} —{" "}
								<code className="font-mono">
									{currentBinding.cronExpression}
								</code>
							</div>
						)}
					</div>

					<div className="flex items-center gap-4">
						{projectSelector}
						{bindings.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">Cron:</span>
								<Select
									value={currentBindingId ?? ""}
									onValueChange={(v) => {
										setSelectedBindingId(v);
										setPage(0);
									}}
								>
									<SelectTrigger className="w-[240px]">
										<SelectValue placeholder="Select cron" />
									</SelectTrigger>
									<SelectContent>
										{bindings.map((binding) => (
											<SelectItem key={binding.id} value={binding.id}>
												{binding.bindingName}
												<span className="ml-2 text-xs text-muted-foreground font-mono">
													{binding.cronExpression}
												</span>
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
						<Button
							size="sm"
							disabled={!currentBindingId || triggerMutation.isPending}
							onClick={() => {
								if (!currentBindingId) {
									return;
								}
								triggerMutation.mutate({
									params: {
										path: { id: orgId, bindingId: currentBindingId },
									},
								});
							}}
						>
							<Play className="w-4 h-4 mr-1" />
							{triggerMutation.isPending ? "Running..." : "Run now"}
						</Button>
					</div>
				</div>

				<OrganizationLogsOffNote
					place="crons"
					projects={projects}
					selectedId={selectedProjectId}
				/>

				<div className="flex items-center gap-3 flex-wrap">
					<Select
						value={statusFilter}
						onValueChange={(v) => {
							setStatusFilter(v as "all" | "running" | "completed" | "failed");
							setPage(0);
						}}
					>
						<SelectTrigger className="w-[160px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{STATUS_OPTIONS.map((o) => (
								<SelectItem key={o.value} value={o.value}>
									{o.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					<Select
						value={sinceFilter}
						onValueChange={(v) => {
							setSinceFilter(v);
							setPage(0);
						}}
					>
						<SelectTrigger className="w-[160px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{SINCE_OPTIONS.map((o) => (
								<SelectItem key={o.value} value={o.value}>
									{o.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>

				<CronExecutionsTable
					executions={executionsData?.executions as CronExecution[] | undefined}
					isLoading={executionsLoading}
					orgId={orgId}
					projectId={currentBinding?.projectId ?? ""}
					bindingId={currentBindingId ?? ""}
				/>

				{(page > 0 || hasMore) && (
					<div className="flex items-center justify-between pt-2">
						<button
							className="text-sm px-4 py-2 rounded-lg dark:bg-white/[0.06] bg-gray-100 dark:hover:bg-white/[0.1] hover:bg-gray-200 disabled:opacity-40 transition-colors"
							disabled={page === 0}
							onClick={() => {
								setPage((p) => p - 1);
							}}
						>
							Previous
						</button>
						<span className="text-sm text-muted-foreground">
							Page {page + 1}
						</span>
						<button
							className="text-sm px-4 py-2 rounded-lg dark:bg-white/[0.06] bg-gray-100 dark:hover:bg-white/[0.1] hover:bg-gray-200 disabled:opacity-40 transition-colors"
							disabled={!hasMore}
							onClick={() => {
								setPage((p) => p + 1);
							}}
						>
							Next
						</button>
					</div>
				)}
			</div>
		</div>
	);
}
