"use client";

import { useQuery } from "@tanstack/react-query";
import { Archive, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useMemo, useCallback, useState } from "react";

import { useAppConfig } from "@/lib/config";
import { useDashboardContext } from "@/lib/dashboard-context";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsResponse =
	paths["/orgs/{id}/projects"]["get"]["responses"][200]["content"]["application/json"];

interface StateInfo {
	id: string;
	name: string;
	createdAt: string;
	updatedAt: string;
	bindingsCount: number;
}

interface StateEntry {
	key: string;
	value: string;
}

interface Project {
	id: string;
	name: string;
}

interface Props {
	orgId: string;
	initialProjectsData: ProjectsResponse | null;
}

const PAGE_SIZE = 20;

export function OrganizationStateClient({ orgId, initialProjectsData }: Props) {
	const { selectedOrganization } = useDashboardContext();
	const config = useAppConfig();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");
	const stateIdParam = searchParams.get("state");

	const [selectedStateId, setSelectedStateId] = useState<string | null>(
		stateIdParam,
	);
	const [offset, setOffset] = useState(0);
	const [search, setSearch] = useState("");
	const [searchInput, setSearchInput] = useState("");

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			params.delete("state");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	const updateStateQueryParam = useCallback(
		(stateId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("state", stateId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
			setSelectedStateId(stateId);
			setOffset(0);
			setSearch("");
			setSearchInput("");
		},
		[searchParams, router, pathname],
	);

	// Fetch projects for the organization
	const { data: projectsData, isLoading: isLoadingProjects } = useQuery({
		queryKey: ["orgProjects", orgId],
		queryFn: async () => {
			const res = await fetch(`${config.apiUrl}/orgs/${orgId}/projects`, {
				credentials: "include",
			});
			return await res.json();
		},
		enabled: !!orgId,
		initialData: initialProjectsData ?? undefined,
	});

	const projects = useMemo(
		() => (projectsData?.projects as Project[]) ?? [],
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

	// Fetch state resources for the organization
	const { data: statesData, isLoading } = useQuery({
		queryKey: ["orgStates", orgId, selectedProjectId],
		queryFn: async () => {
			const url = new URL(`${config.apiUrl}/orgs/org/${orgId}/states`);
			if (selectedProjectId !== "all") {
				url.searchParams.set("projectId", selectedProjectId);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!orgId,
	});

	const states = useMemo(
		() => (statesData?.states as StateInfo[]) ?? [],
		[statesData?.states],
	);

	const currentStateId = useMemo(() => {
		if (selectedStateId && states.some((s) => s.id === selectedStateId)) {
			return selectedStateId;
		}
		return states[0]?.id ?? null;
	}, [states, selectedStateId]);

	const currentState = states.find((s) => s.id === currentStateId);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);

	// Fetch state entries for the selected state
	const { data: entriesData, isLoading: entriesLoading } = useQuery({
		queryKey: ["orgStateEntries", orgId, currentStateId, offset, search],
		queryFn: async () => {
			const url = new URL(
				`${config.apiUrl}/orgs/org/${orgId}/states/${currentStateId}/entries`,
			);
			url.searchParams.set("limit", String(PAGE_SIZE));
			url.searchParams.set("offset", String(offset));
			if (search) {
				url.searchParams.set("search", search);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!orgId && !!currentStateId,
		refetchInterval: 5000,
	});

	const entries = (entriesData?.entries as StateEntry[]) ?? [];
	const hasMore = entriesData?.hasMore ?? false;
	const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

	const handleSearch = (e: React.FormEvent) => {
		e.preventDefault();
		setSearch(searchInput);
		setOffset(0);
	};

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">State</h2>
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
					<h2 className="text-3xl font-bold tracking-tight">State</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Archive className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using state stores.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (states.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">State</h2>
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
					</div>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Archive className="h-5 w-5" />
								No State Stores
							</CardTitle>
							<CardDescription>
								{selectedProject
									? `The project "${selectedProject.name}" does not have any state bindings.`
									: "No state stores found in this organization."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								State stores are automatically created when you deploy a project
								with state bindings configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`state:
  MY_STATE: default
  USER_STATE: users`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This creates two state stores:{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									default
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									users
								</code>
								. They can be accessed from your deployed code via{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.MY_STATE
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.USER_STATE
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
					<h2 className="text-3xl font-bold tracking-tight">State</h2>
					<div className="flex items-center gap-4">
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
						{states.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">
									State Store:
								</span>
								<Select
									value={currentStateId ?? ""}
									onValueChange={updateStateQueryParam}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select state store" />
									</SelectTrigger>
									<SelectContent>
										{states.map((state) => (
											<SelectItem key={state.id} value={state.id}>
												{state.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentState && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							State Store:{" "}
							<code className="font-mono">{currentState.name}</code>
						</span>
						<span>Bindings: {currentState.bindingsCount}</span>
					</div>
				)}

				{currentStateId && selectedOrganization && (
					<>
						<form onSubmit={handleSearch} className="flex gap-2">
							<Input
								placeholder="Search by key..."
								value={searchInput}
								onChange={(e) => {
									setSearchInput(e.target.value);
								}}
								className="max-w-sm"
							/>
							<Button type="submit" variant="outline" size="sm">
								<Search className="h-4 w-4 mr-1" />
								Search
							</Button>
							{search && (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => {
										setSearch("");
										setSearchInput("");
										setOffset(0);
									}}
								>
									Clear
								</Button>
							)}
						</form>

						<Card>
							<CardHeader>
								<CardTitle>State Entries</CardTitle>
								<CardDescription>
									Key-value entries in this state store (auto-refreshes every 5
									seconds)
								</CardDescription>
							</CardHeader>
							<CardContent>
								{entriesLoading ? (
									<div className="text-center py-8 text-muted-foreground">
										Loading...
									</div>
								) : entries.length === 0 ? (
									<div className="text-center py-8 text-muted-foreground">
										No entries in this state store
									</div>
								) : (
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>Key</TableHead>
												<TableHead>Value</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{entries.map((entry) => (
												<TableRow key={entry.key}>
													<TableCell className="font-mono text-sm">
														{entry.key}
													</TableCell>
													<TableCell className="max-w-[400px] truncate font-mono text-xs text-muted-foreground">
														{entry.value}
													</TableCell>
												</TableRow>
											))}
										</TableBody>
									</Table>
								)}
							</CardContent>
						</Card>

						{(offset > 0 || hasMore) && (
							<div className="flex items-center justify-between">
								<p className="text-sm text-muted-foreground">
									Page {currentPage}
								</p>
								<div className="flex gap-2">
									<Button
										variant="outline"
										size="sm"
										onClick={() => {
											setOffset(Math.max(0, offset - PAGE_SIZE));
										}}
										disabled={offset === 0}
									>
										<ChevronLeft className="h-4 w-4" />
										Previous
									</Button>
									<Button
										variant="outline"
										size="sm"
										onClick={() => {
											setOffset(offset + PAGE_SIZE);
										}}
										disabled={!hasMore}
									>
										Next
										<ChevronRight className="h-4 w-4" />
									</Button>
								</div>
							</div>
						)}
					</>
				)}
			</div>
		</div>
	);
}
