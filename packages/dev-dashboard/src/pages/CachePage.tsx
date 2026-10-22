import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useState } from "react";
import { useParams } from "react-router-dom";

import { EmptyState, LoadingState, PageHeader } from "@/components/shared";
import { fetchCacheEntries, type CacheEntry } from "@/lib/api";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Input,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

const PAGE_SIZE = 20;

function formatExpiry(expiresAt: number | null): string {
	if (expiresAt === null) {
		return "Never";
	}
	const remaining = expiresAt - Math.floor(Date.now() / 1000);
	if (remaining <= 0) {
		return "Expired";
	}
	if (remaining < 60) {
		return `${remaining}s`;
	}
	if (remaining < 3600) {
		return `${Math.floor(remaining / 60)}m`;
	}
	if (remaining < 86400) {
		return `${Math.floor(remaining / 3600)}h`;
	}
	return `${Math.floor(remaining / 86400)}d`;
}

function CacheEntriesTable({
	entries,
	isLoading,
}: {
	entries: CacheEntry[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Cache Entries</CardTitle>
				<CardDescription>
					Key-value entries in this cache store (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !entries?.length ? (
					<EmptyState>No entries in this cache store</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Key</TableHead>
								<TableHead>Value</TableHead>
								<TableHead>Expires</TableHead>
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
									<TableCell className="font-mono text-xs text-muted-foreground">
										{formatExpiry(entry.expiresAt)}
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}

export function CachePage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";
	const [offset, setOffset] = useState(0);
	const [search, setSearch] = useState("");
	const [searchInput, setSearchInput] = useState("");

	const { data, isLoading } = useQuery({
		queryKey: ["cacheEntries", bindingName, offset, search],
		queryFn: () => fetchCacheEntries(bindingName, PAGE_SIZE, offset, search),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const hasMore = data?.hasMore ?? false;
	const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

	const handleSearch = (e: React.FormEvent) => {
		e.preventDefault();
		setSearch(searchInput);
		setOffset(0);
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`Cache: ${bindingName}`} />

				<form onSubmit={handleSearch} className="flex gap-2">
					<Input
						placeholder="Search by key..."
						value={searchInput}
						onChange={(e) => setSearchInput(e.target.value)}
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

				<CacheEntriesTable entries={data?.entries} isLoading={isLoading} />

				{(offset > 0 || hasMore) && (
					<div className="flex items-center justify-between">
						<p className="text-sm text-muted-foreground">Page {currentPage}</p>
						<div className="flex gap-2">
							<Button
								variant="outline"
								size="sm"
								onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
								disabled={offset === 0}
							>
								<ChevronLeft className="h-4 w-4" />
								Previous
							</Button>
							<Button
								variant="outline"
								size="sm"
								onClick={() => setOffset(offset + PAGE_SIZE)}
								disabled={!hasMore}
							>
								Next
								<ChevronRight className="h-4 w-4" />
							</Button>
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
