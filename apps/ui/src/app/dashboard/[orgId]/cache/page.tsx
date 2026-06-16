"use client";

import { useQuery } from "@tanstack/react-query";
import { Search, Zap } from "lucide-react";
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
} from "@meetploy/storybook";

interface CacheInfo {
	id: string;
	name: string;
	createdAt: string;
	updatedAt: string;
	bindingsCount: number;
}

interface CacheEntry {
	key: string;
	value: string | null;
	ttl: number | null;
}

interface Project {
	id: string;
	name: string;
}

function formatTtl(ttl: number | null): string {
	if (ttl === null) {
		return "No expiry";
	}
	if (ttl < 60) {
		return `${ttl}s`;
	}
	if (ttl < 3600) {
		return `${Math.floor(ttl / 60)}m ${ttl % 60}s`;
	}
	if (ttl < 86400) {
		return `${Math.floor(ttl / 3600)}h ${Math.floor((ttl % 3600) / 60)}m`;
	}
	return `${Math.floor(ttl / 86400)}d`;
}

export default function OrganizationCache() {
	const { selectedOrganization } = useDashboardContext();
	const config = useAppConfig();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const projectIdParam = searchParams.get("project");
	const cacheIdParam = searchParams.get("cache");

	const [selectedCacheId, setSelectedCacheId] = useState<string | null>(
		cacheIdParam,
	);
	const [keyInput, setKeyInput] = useState("");
	const [lookupKey, setLookupKey] = useState("");

	const updateProjectQueryParam = useCallback(
		(projectId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("project", projectId);
			params.delete("cache");
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
		},
		[searchParams, router, pathname],
	);

	const updateCacheQueryParam = useCallback(
		(cacheId: string) => {
			const params = new URLSearchParams(searchParams.toString());
			params.set("cache", cacheId);
			router.push(`${pathname}?${params.toString()}`, { scroll: false });
			setSelectedCacheId(cacheId);
			setKeyInput("");
			setLookupKey("");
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

	// Fetch cache resources for the organization
	const { data: cachesData, isLoading } = useQuery({
		queryKey: ["orgCaches", selectedOrganization?.id, selectedProjectId],
		queryFn: async () => {
			const url = new URL(
				`${config.apiUrl}/orgs/org/${selectedOrganization?.id}/caches`,
			);
			if (selectedProjectId !== "all") {
				url.searchParams.set("projectId", selectedProjectId);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!selectedOrganization?.id,
	});

	const caches = useMemo(
		() => (cachesData?.caches as CacheInfo[]) ?? [],
		[cachesData?.caches],
	);

	const currentCacheId = useMemo(() => {
		if (selectedCacheId && caches.some((s) => s.id === selectedCacheId)) {
			return selectedCacheId;
		}
		return caches[0]?.id ?? null;
	}, [caches, selectedCacheId]);

	const currentCache = caches.find((s) => s.id === currentCacheId);
	const selectedProject =
		selectedProjectId === "all"
			? null
			: projects.find((p) => p.id === selectedProjectId);

	// Look up a single entry in the selected cache
	const { data: entry, isFetching } = useQuery({
		queryKey: [
			"orgCacheEntry",
			selectedOrganization?.id,
			currentCacheId,
			lookupKey,
		],
		queryFn: async (): Promise<CacheEntry> => {
			const url = new URL(
				`${config.apiUrl}/orgs/org/${selectedOrganization?.id}/caches/${currentCacheId}/entry`,
			);
			url.searchParams.set("key", lookupKey);
			const res = await fetch(url.toString(), { credentials: "include" });
			return (await res.json()) as CacheEntry;
		},
		enabled: !!selectedOrganization?.id && !!currentCacheId && lookupKey !== "",
	});

	const handleLookup = (e: React.FormEvent) => {
		e.preventDefault();
		setLookupKey(keyInput);
	};

	if (isLoadingProjects || isLoading) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<h2 className="text-3xl font-bold tracking-tight">Cache</h2>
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
					<h2 className="text-3xl font-bold tracking-tight">Cache</h2>
					<Card>
						<CardHeader>
							<CardTitle className="flex items-center gap-2">
								<Zap className="h-5 w-5" />
								No Projects
							</CardTitle>
							<CardDescription>
								Create a project to start using cache stores.
							</CardDescription>
						</CardHeader>
					</Card>
				</div>
			</div>
		);
	}

	if (caches.length === 0) {
		return (
			<div className="flex flex-col">
				<div className="flex-1 space-y-4 pt-6">
					<div className="flex items-center justify-between">
						<h2 className="text-3xl font-bold tracking-tight">Cache</h2>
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
								<Zap className="h-5 w-5" />
								No Cache Stores
							</CardTitle>
							<CardDescription>
								{selectedProject
									? `The project "${selectedProject.name}" does not have any cache bindings.`
									: "No cache stores found in this organization."}
							</CardDescription>
						</CardHeader>
						<CardContent>
							<p className="text-sm text-muted-foreground">
								Cache stores are automatically created when you deploy a project
								with cache bindings configured in your{" "}
								<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">
									ploy.yaml
								</code>{" "}
								file. For example:
							</p>
							<pre className="mt-3 rounded-md bg-muted p-3 text-sm font-mono">
								{`cache:
  MY_CACHE: default`}
							</pre>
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
					<h2 className="text-3xl font-bold tracking-tight">Cache</h2>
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
						{caches.length > 1 && (
							<div className="flex items-center gap-2">
								<span className="text-sm text-muted-foreground">
									Cache Store:
								</span>
								<Select
									value={currentCacheId ?? ""}
									onValueChange={updateCacheQueryParam}
								>
									<SelectTrigger className="w-[200px]">
										<SelectValue placeholder="Select cache store" />
									</SelectTrigger>
									<SelectContent>
										{caches.map((cache) => (
											<SelectItem key={cache.id} value={cache.id}>
												{cache.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						)}
					</div>
				</div>

				{currentCache && (
					<div className="flex items-center gap-4 text-sm text-muted-foreground">
						<span>
							Cache Store:{" "}
							<code className="font-mono">{currentCache.name}</code>
						</span>
						<span>Bindings: {currentCache.bindingsCount}</span>
					</div>
				)}

				{currentCacheId && selectedOrganization && (
					<>
						<form onSubmit={handleLookup} className="flex gap-2">
							<Input
								placeholder="Look up a key..."
								value={keyInput}
								onChange={(e) => {
									setKeyInput(e.target.value);
								}}
								className="max-w-sm"
							/>
							<Button
								type="submit"
								variant="outline"
								size="sm"
								disabled={!keyInput}
							>
								<Search className="h-4 w-4 mr-1" />
								Look up
							</Button>
						</form>

						<Card>
							<CardHeader>
								<CardTitle>Cache Lookup</CardTitle>
								<CardDescription>
									Cache is a large, ephemeral keyspace, so entries are not
									listed. Look up a key to view its value and remaining TTL.
								</CardDescription>
							</CardHeader>
							<CardContent>
								{lookupKey === "" ? (
									<div className="text-center py-8 text-muted-foreground">
										Enter a key above to look it up
									</div>
								) : isFetching ? (
									<div className="text-center py-8 text-muted-foreground">
										Loading...
									</div>
								) : !entry || entry.value === null ? (
									<div className="text-center py-8 text-muted-foreground">
										No value found for{" "}
										<code className="font-mono">{lookupKey}</code>
									</div>
								) : (
									<dl className="space-y-4">
										<div>
											<dt className="text-xs uppercase tracking-wider text-muted-foreground">
												Key
											</dt>
											<dd className="font-mono text-sm">{entry.key}</dd>
										</div>
										<div>
											<dt className="text-xs uppercase tracking-wider text-muted-foreground">
												Value
											</dt>
											<dd className="font-mono text-sm break-all whitespace-pre-wrap">
												{entry.value}
											</dd>
										</div>
										<div>
											<dt className="text-xs uppercase tracking-wider text-muted-foreground">
												Expires
											</dt>
											<dd className="font-mono text-sm">
												{formatTtl(entry.ttl)}
											</dd>
										</div>
									</dl>
								)}
							</CardContent>
						</Card>
					</>
				)}
			</div>
		</div>
	);
}
