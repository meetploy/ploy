"use client";

import { Database } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback } from "react";

import { BackupTab } from "@/app/dashboard/[orgId]/[projectId]/database/_components/backup/backup-tab";
import { SqlEditor } from "@/app/dashboard/[orgId]/[projectId]/database/_components/sql-editor";
import { TableBrowser } from "@/app/dashboard/[orgId]/[projectId]/database/_components/table-browser";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/lib/components/tabs";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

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

export default function OrganizationDatabases() {
	const { selectedOrganization } = useDashboardContext();
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();

	// Get state from URL query params
	const tabParam = searchParams.get("tab");
	const activeTab =
		tabParam && ["query", "tables", "backups"].includes(tabParam)
			? tabParam
			: "query";
	const projectIdParam = searchParams.get("project");
	const databaseIdParam = searchParams.get("db");
	const tableParam = searchParams.get("table");

	const updateQueryParams = useCallback(
		(updates: Record<string, string | null>) => {
			const params = new URLSearchParams(searchParams.toString());
			for (const [key, value] of Object.entries(updates)) {
				if (value === null) {
					params.delete(key);
				} else {
					params.set(key, value);
				}
			}
			router.replace(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	const setActiveTab = useCallback(
		(tab: string) => {
			updateQueryParams({ tab });
		},
		[updateQueryParams],
	);

	const setSelectedTable = useCallback(
		(table: string | null) => {
			updateQueryParams({ table });
		},
		[updateQueryParams],
	);

	// Fetch projects for the organization
	const { data: projectsData, isLoading: isLoadingProjects } = api.useQuery(
		"get",
		"/orgs/{id}/projects",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
				},
			},
		},
		{
			enabled: !!selectedOrganization?.id,
		},
	);

	const projects = useMemo(
		() => (projectsData?.projects as Project[]) || [],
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

	const setSelectedProjectId = useCallback(
		(projectId: string) => {
			// Reset database and table selection when changing project
			updateQueryParams({ project: projectId, db: null, table: null });
		},
		[updateQueryParams],
	);

	// Build query params - only include projectId when filtering by specific project
	const databaseQueryParams =
		selectedProjectId !== "all" ? { projectId: selectedProjectId } : {};

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{id}/databases",
		{
			params: {
				path: {
					id: selectedOrganization?.id ?? "",
				},
				query: databaseQueryParams,
			},
		},
		{
			enabled: !!selectedOrganization?.id,
			// Force refetch when project selection changes
			queryKey: [
				"orgs",
				selectedOrganization?.id,
				"databases",
				selectedProjectId,
			],
		},
	);

	const databases = useMemo(
		() => (data?.databases as DatabaseInfo[]) || [],
		[data?.databases],
	);

	// Derive selected database name from URL or default to first database
	const selectedDatabaseName = useMemo(() => {
		if (databases.length === 0) {
			return null;
		}
		if (
			databaseIdParam &&
			databases.some((db) => db.name === databaseIdParam)
		) {
			return databaseIdParam;
		}
		return databases[0].name;
	}, [databases, databaseIdParam]);

	const setSelectedDatabaseName = useCallback(
		(dbName: string) => {
			// Reset table selection when changing database
			updateQueryParams({ db: dbName, table: null });
		},
		[updateQueryParams],
	);

	const currentDatabase = databases.find(
		(db) => db.name === selectedDatabaseName,
	);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);
	const selectedTable = tableParam || null;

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
								value={selectedProjectId || "all"}
								onValueChange={setSelectedProjectId}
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
								value={selectedProjectId || "all"}
								onValueChange={setSelectedProjectId}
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
									value={selectedDatabaseName || ""}
									onValueChange={setSelectedDatabaseName}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select database" />
									</SelectTrigger>
									<SelectContent>
										{databases.map((db) => (
											<SelectItem key={db.id} value={db.name}>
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

				{currentDatabase && selectedOrganization && (
					<Tabs value={activeTab} onValueChange={setActiveTab}>
						<TabsList>
							<TabsTrigger value="query">SQL Editor</TabsTrigger>
							<TabsTrigger value="tables">Tables</TabsTrigger>
							<TabsTrigger value="backups">Backups</TabsTrigger>
						</TabsList>

						<TabsContent value="query" className="mt-4">
							<SqlEditor
								mode="org"
								orgId={selectedOrganization.id}
								databaseId={currentDatabase.id}
								organizationPlan={selectedOrganization.plan || "free"}
							/>
						</TabsContent>

						<TabsContent value="tables" className="mt-4">
							<TableBrowser
								mode="org"
								orgId={selectedOrganization.id}
								databaseId={currentDatabase.id}
								selectedTable={selectedTable}
								onSelectTable={setSelectedTable}
							/>
						</TabsContent>

						<TabsContent value="backups" className="mt-4">
							<BackupTab
								orgId={selectedOrganization.id}
								databaseId={currentDatabase.id}
								databaseName={currentDatabase.name}
								organizationPlan={selectedOrganization.plan || "free"}
							/>
						</TabsContent>
					</Tabs>
				)}
			</div>
		</div>
	);
}
