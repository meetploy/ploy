"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, FolderOpen, Search } from "lucide-react";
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

interface FileStorageInfo {
	id: string;
	name: string;
	createdAt: string;
	updatedAt: string;
	bindingsCount: number;
}

interface FileStorageEntry {
	key: string;
	size: number;
	contentType: string;
}

interface Project {
	id: string;
	name: string;
}

function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const PAGE_SIZE = 20;

export default function OrganizationFileStorage() {
	const { selectedOrganization } = useDashboardContext();
	const config = useAppConfig();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");
	const fsIdParam = searchParams.get("fs");

	const [selectedFsId, setSelectedFsId] = useState<string | null>(fsIdParam);
	const [offset, setOffset] = useState(0);
	const [search, setSearch] = useState("");
	const [searchInput, setSearchInput] = useState("");

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			params.delete("fs");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	const updateFsQueryParam = useCallback(
		(fsId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("fs", fsId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
			setSelectedFsId(fsId);
			setOffset(0);
			setSearch("");
			setSearchInput("");
		},
		[searchParams, router, pathname],
	);

	// Fetch projects for the organization
	const { data: projectsData, isLoading: isLoadingProjects } = useQuery({
		queryKey: ["orgProjects", selectedOrganization?.id],
		queryFn: async () => {
			const res = await fetch(
				`${config.apiUrl}/orgs/${selectedOrganization?.id}/projects`,
				{ credentials: "include" },
			);
			return await res.json();
		},
		enabled: !!selectedOrganization?.id,
	});

	const projects = useMemo(
		() => (projectsData?.projects as Project[]) || [],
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

	// Fetch file storage resources for the organization
	const { data: fileStoragesData, isLoading } = useQuery({
		queryKey: ["orgFileStorages", selectedOrganization?.id, selectedProjectId],
		queryFn: async () => {
			const url = new URL(
				`${config.apiUrl}/orgs/org/${selectedOrganization?.id}/file-storages`,
			);
			if (selectedProjectId !== "all") {
				url.searchParams.set("projectId", selectedProjectId);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!selectedOrganization?.id,
	});

	const fileStorages = useMemo(
		() => (fileStoragesData?.fileStorages as FileStorageInfo[]) || [],
		[fileStoragesData?.fileStorages],
	);

	const currentFsId = useMemo(() => {
		if (selectedFsId && fileStorages.some((s) => s.id === selectedFsId)) {
			return selectedFsId;
		}
		return fileStorages[0]?.id || null;
	}, [fileStorages, selectedFsId]);

	const currentFs = fileStorages.find((s) => s.id === currentFsId);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);

	// Fetch file storage entries for the selected file storage
	const { data: entriesData, isLoading: entriesLoading } = useQuery({
		queryKey: [
			"orgFileStorageEntries",
			selectedOrganization?.id,
			currentFsId,
			offset,
			search,
		],
		queryFn: async () => {
			const url = new URL(
				`${config.apiUrl}/orgs/org/${selectedOrganization?.id}/file-storages/${currentFsId}/entries`,
			);
			url.searchParams.set("limit", String(PAGE_SIZE));
			url.searchParams.set("offset", String(offset));
			if (search) {
				url.searchParams.set("search", search);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!selectedOrganization?.id && !!currentFsId,
		refetchInterval: 5000,
	});

	const entries = (entriesData?.entries as FileStorageEntry[]) || [];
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
					<h2 className="text-3xl font-bold tracking-tight">File Storage</h2>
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
					<h2 className="text-3xl font-bold tracking-tight">File Storage</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<FolderOpen className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using file storage.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (fileStorages.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">File Storage</h2>
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId || "all"}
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
								<FolderOpen className="h-5 w-5" />
								No File Storages
							</CardTitle>
							<CardDescription>
								{selectedProject
									? `The project "${selectedProject.name}" does not have any file storage bindings.`
									: "No file storages found in this organization."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								File storages are automatically created when you deploy a
								project with file storage bindings configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`fs:
  MY_BUCKET: default
  USER_FILES: uploads`}
							</pre>
							<p className="mt-3 text-sm text-muted-foreground">
								This creates two file storages:{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									default
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									uploads
								</code>
								. They can be accessed from your deployed code via{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.MY_BUCKET
								</code>{" "}
								and{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									env.USER_FILES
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
					<h2 className="text-3xl font-bold tracking-tight">File Storage</h2>
					<div className="flex items-center gap-4">
						<div className="flex items-center gap-2">
							<span className="text-sm text-muted-foreground">Project:</span>
							<Select
								value={selectedProjectId || "all"}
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
						{fileStorages.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">
									File Storage:
								</span>
								<Select
									value={currentFsId || ""}
									onValueChange={updateFsQueryParam}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select file storage" />
									</SelectTrigger>
									<SelectContent>
										{fileStorages.map((fs) => (
											<SelectItem key={fs.id} value={fs.id}>
												{fs.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentFs && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							File Storage: <code className="font-mono">{currentFs.name}</code>
						</span>
						<span>Bindings: {currentFs.bindingsCount}</span>
					</div>
				)}

				{currentFsId && selectedOrganization && (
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
								<CardTitle>File Storage Entries</CardTitle>
								<CardDescription>
									Files in this storage (auto-refreshes every 5 seconds)
								</CardDescription>
							</CardHeader>
							<CardContent>
								{entriesLoading ? (
									<div className="text-center py-8 text-muted-foreground">
										Loading...
									</div>
								) : entries.length === 0 ? (
									<div className="text-center py-8 text-muted-foreground">
										No entries in this file storage
									</div>
								) : (
									<Table>
										<TableHeader>
											<TableRow>
												<TableHead>Key</TableHead>
												<TableHead>Size</TableHead>
												<TableHead>Content Type</TableHead>
											</TableRow>
										</TableHeader>
										<TableBody>
											{entries.map((entry) => (
												<TableRow key={entry.key}>
													<TableCell className="font-mono text-sm">
														{entry.key}
													</TableCell>
													<TableCell className="font-mono text-xs text-muted-foreground">
														{formatSize(entry.size)}
													</TableCell>
													<TableCell className="font-mono text-xs text-muted-foreground">
														{entry.contentType}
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
