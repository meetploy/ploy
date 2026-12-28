"use client";

import { Database } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback } from "react";

import { BackupTab } from "@/app/dashboard/[orgId]/[projectId]/database/_components/backup/backup-tab";
import { InsightsTab } from "@/app/dashboard/[orgId]/[projectId]/database/_components/insights/insights-tab";
import { SettingsTab } from "@/app/dashboard/[orgId]/[projectId]/database/_components/settings/settings-tab";
import { SqlEditor } from "@/app/dashboard/[orgId]/[projectId]/database/_components/sql-editor";
import { TableBrowser } from "@/app/dashboard/[orgId]/[projectId]/database/_components/table-browser";
import { useDatabaseQueryParams } from "@/hooks/use-database-query-params";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];
export type DatabasesResponse =
	paths["/orgs/{id}/databases"]["get"]["responses"][200]["content"]["application/json"];

interface DatabaseInfo {
	id: string;
	name: string;
	region: string;
	createdAt: string;
	updatedAt: string;
}

interface Project {
	id: string;
	name: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
	initialDatabasesData: DatabasesResponse | null;
}

export function OrganizationDatabasesClient({
	orgId,
	initialProjectsData,
	initialDatabasesData,
}: Props) {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			params.delete("db");
			params.delete("table");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	// Fetch projects for the organization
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
		() => (projectsData?.projects as Project[]) ?? [],
		[projectsData?.projects],
	);

	// Derive selected project ID from URL or default to "all"
	// "all" means show all databases across all projects
	const selectedProjectId = useMemo(() => {
		if (projectIdParam === "all") {
			return "all";
		}
		if (projectIdParam && projects.some((p) => p.id === projectIdParam)) {
			return projectIdParam;
		}
		return "all";
	}, [projects, projectIdParam]);

	// The server prefetches databases for the default view (all projects). Seed the
	// query with that data only when no specific project is selected; filtered
	// queries fetch fresh on the client.
	const isDefaultDatabasesQuery = selectedProjectId === "all";

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/databases",
		{
			params: {
				path: {
					id: orgId,
				},
				query: {
					// Only pass projectId if a specific project is selected
					projectId:
						selectedProjectId !== "all" ? selectedProjectId : undefined,
				},
			},
		},
		{
			enabled: !!orgId,
			initialData: isDefaultDatabasesQuery
				? (initialDatabasesData ?? undefined)
				: undefined,
		},
	);

	const databases = useMemo(
		() => (data?.databases as DatabaseInfo[]) ?? [],
		[data?.databases],
	);

	const {
		activeTab,
		setActiveTab,
		selectedDatabaseId,
		setSelectedDatabaseId,
		selectedTable,
		setSelectedTable,
	} = useDatabaseQueryParams({ databases });

	const currentDatabase = databases.find((db) => db.id === selectedDatabaseId);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);
	const projectItems = [
		{ value: "all", label: "All Projects" },
		...projects.map((p) => ({ value: p.id, label: p.name })),
	];
	const databaseItems = databases.map((db) => ({
		value: db.id,
		label: db.name,
	}));

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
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
					<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Database className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using databases.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (databases.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? "all"}
								onValueChange={updateProjectQueryParam}
								items={projectItems}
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
					</div>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Database className="h-5 w-5" />
								No Databases
							</CardTitle>
							<CardDescription>
								{selectedProject
									? `The project "${selectedProject.name}" does not have any database bindings.`
									: "No databases found in this organization."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								Databases are automatically created when you deploy a project
								with database bindings configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`db:
  DB: default
  USERS_DB: users`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This creates two databases:{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									default
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									users
								</code>
								. They can be accessed from your deployed code via{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.DB
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.USERS_DB
								</code>
								.
							</p>
						</CardContent>
					</Card>
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Databases</h2>
					<div className="flex items-center gap-4">
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId ?? "all"}
								onValueChange={updateProjectQueryParam}
								items={projectItems}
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
						{databases.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">Database:</span>
								<Select
									value={selectedDatabaseId ?? ""}
									onValueChange={setSelectedDatabaseId}
									items={databaseItems}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select database" />
									</SelectTrigger>
									<SelectContent>
										{databases.map((db) => (
											<SelectItem key={db.id} value={db.id}>
												{db.name}
												<span className="ml-2 text-xs text-muted-foreground">
													({db.region})
												</span>
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentDatabase && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						{selectedProject && projects.length === 1 && (
							<span>
								Project:{" "}
								<code className="font-mono">{selectedProject.name}</code>
							</span>
						)}
						<span>
							Database:{" "}
							<code className="font-mono">{currentDatabase.name}</code>
						</span>
						<span>Region: {currentDatabase.region}</span>
					</div>
				)}

				{selectedDatabaseId && selectedOrganization && (
					<Tabs value={activeTab} onValueChange={setActiveTab}>
						<TabsList>
							<TabsTrigger value="insights">Insights</TabsTrigger>
							<TabsTrigger value="query">SQL Editor</TabsTrigger>
							<TabsTrigger value="tables">Tables</TabsTrigger>
							<TabsTrigger value="backups">Backups</TabsTrigger>
							<TabsTrigger value="settings">Settings</TabsTrigger>
						</TabsList>

						<TabsContent value="insights" className="mt-4">
							<InsightsTab
								orgId={selectedOrganization.id}
								databaseId={selectedDatabaseId}
								organizationPlan={selectedOrganization.plan ?? "free"}
							/>
						</TabsContent>

						<TabsContent value="query" className="mt-4">
							<SqlEditor
								mode="org"
								orgId={selectedOrganization.id}
								databaseId={selectedDatabaseId}
								organizationPlan={selectedOrganization.plan ?? "free"}
							/>
						</TabsContent>

						<TabsContent value="tables" className="mt-4">
							<TableBrowser
								mode="org"
								orgId={selectedOrganization.id}
								databaseId={selectedDatabaseId}
								selectedTable={selectedTable}
								onSelectTable={setSelectedTable}
							/>
						</TabsContent>

						<TabsContent value="backups" className="mt-4">
							<BackupTab />
						</TabsContent>

						<TabsContent value="settings" className="mt-4">
							{currentDatabase && (
								<SettingsTab
									mode="org"
									orgId={selectedOrganization.id}
									databaseId={selectedDatabaseId}
									databaseName={currentDatabase.name}
									onDeleted={() => setActiveTab("insights")}
								/>
							)}
						</TabsContent>
					</Tabs>
				)}
			</div>
		</div>
	);
}
