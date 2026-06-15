"use client";

import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useState } from "react";

import { useAppConfig } from "@/lib/config";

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
} from "@meetploy/storybook";

interface CacheBinding {
	id: string;
	bindingName: string;
	cacheId: string;
	cacheName: string;
}

interface CacheEntry {
	key: string;
	value: string | null;
	ttl: number | null;
}

interface CachePageClientProps {
	projectId: string;
	bindings: CacheBinding[];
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

export function CachePageClient({ projectId, bindings }: CachePageClientProps) {
	const config = useAppConfig();
	const [selectedCacheId, setSelectedCacheId] = useState<string>(
		bindings[0]?.cacheId || "",
	);
	const [keyInput, setKeyInput] = useState("");
	const [lookupKey, setLookupKey] = useState("");

	const currentBinding = bindings.find((b) => b.cacheId === selectedCacheId);

	const { data, isFetching } = useQuery({
		queryKey: ["projectCacheEntry", projectId, selectedCacheId, lookupKey],
		queryFn: async (): Promise<CacheEntry> => {
			const url = new URL(
				`${config.apiUrl}/projects/${projectId}/caches/${selectedCacheId}/entry`,
			);
			url.searchParams.set("key", lookupKey);
			const res = await fetch(url.toString(), { credentials: "include" });
			return (await res.json()) as CacheEntry;
		},
		enabled: !!selectedCacheId && lookupKey !== "",
	});

	const handleLookup = (e: React.FormEvent) => {
		e.preventDefault();
		setLookupKey(keyInput);
	};

	const handleCacheChange = (cacheId: string) => {
		setSelectedCacheId(cacheId);
		setKeyInput("");
		setLookupKey("");
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-8 pt-6">
				{/* Header Section */}
				<header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 tracking-tight">
							Cache
						</h1>
						{currentBinding && (
							<div className="flex items-center gap-6 mt-2 text-sm dark:text-gray-500 text-gray-600 font-medium">
								<span>
									Store:{" "}
									<code className="font-mono">{currentBinding.cacheName}</code>
								</span>
							</div>
						)}
					</div>

					{bindings.length >= 1 && (
						<div className="w-full md:w-64">
							<div className="flex items-center gap-3">
								<span className="text-sm dark:text-gray-400 text-gray-500">
									Cache:
								</span>
								<Select
									value={selectedCacheId}
									onValueChange={handleCacheChange}
								>
									<SelectTrigger className="flex-1 dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200">
										<div className="flex items-center gap-2">
											<span className="text-sm font-medium dark:text-white text-gray-900">
												{currentBinding?.cacheName || "Select cache"}
											</span>
											<span className="text-xs dark:text-gray-600 text-gray-400 uppercase tracking-wider">
												({currentBinding?.bindingName || ""})
											</span>
										</div>
									</SelectTrigger>
									<SelectContent>
										{bindings.map((binding) => (
											<SelectItem key={binding.id} value={binding.cacheId}>
												{binding.cacheName}
												<span className="ml-2 text-xs text-muted-foreground">
													({binding.bindingName})
												</span>
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						</div>
					)}
				</header>

				{/* Key lookup */}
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

				{/* Result */}
				<Card>
					<CardHeader>
						<CardTitle>Cache Lookup</CardTitle>
						<CardDescription>
							Cache is a large, ephemeral keyspace, so entries are not listed.
							Look up a key to view its value and remaining TTL.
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
						) : !data || data.value === null ? (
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
									<dd className="font-mono text-sm">{data.key}</dd>
								</div>
								<div>
									<dt className="text-xs uppercase tracking-wider text-muted-foreground">
										Value
									</dt>
									<dd className="font-mono text-sm break-all whitespace-pre-wrap">
										{data.value}
									</dd>
								</div>
								<div>
									<dt className="text-xs uppercase tracking-wider text-muted-foreground">
										Expires
									</dt>
									<dd className="font-mono text-sm">{formatTtl(data.ttl)}</dd>
								</div>
							</dl>
						)}
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
