import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { useParams } from "react-router-dom";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";
import { EmptyState, LoadingState, MetricCard, PageHeader } from "@/components/shared";
import { fetchCacheEntries, type CacheEntry } from "@/lib/api";

const PAGE_SIZE = 20;

function formatTtl(ttlSeconds: number): string {
	if (ttlSeconds <= 0) return "expired";
	if (ttlSeconds < 60) return `${ttlSeconds}s`;
	if (ttlSeconds < 3600) return `${Math.floor(ttlSeconds / 60)}m ${ttlSeconds % 60}s`;
	const hours = Math.floor(ttlSeconds / 3600);
	const minutes = Math.floor((ttlSeconds % 3600) / 60);
	return `${hours}h ${minutes}m`;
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
					Active (non-expired) entries in this cache (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !entries?.length ? (
					<EmptyState>No active entries in this cache</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Key</TableHead>
								<TableHead>Value</TableHead>
								<TableHead>TTL</TableHead>
								<TableHead>Expires At</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{entries.map((entry) => (
								<TableRow key={entry.key}>
									<TableCell className="font-mono text-sm">{entry.key}</TableCell>
									<TableCell className="max-w-[300px] truncate font-mono text-xs text-muted-foreground">
										{entry.value}
									</TableCell>
									<TableCell>
										<span className="font-mono text-sm">{formatTtl(entry.ttlSeconds)}</span>
									</TableCell>
									<TableCell className="text-sm text-muted-foreground">
										{new Date(entry.expiresAt).toLocaleString()}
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

	const { data, isLoading } = useQuery({
		queryKey: ["cacheEntries", bindingName, offset],
		queryFn: () => fetchCacheEntries(bindingName, PAGE_SIZE, offset),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const total = data?.total ?? 0;
	const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
	const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`Cache: ${bindingName}`} />

				<div className="grid gap-4 md:grid-cols-2">
					<MetricCard
						title="Active Entries"
						value={total}
						icon={<Clock className="h-4 w-4 text-muted-foreground" />}
						isLoading={isLoading}
					/>
				</div>

				<CacheEntriesTable entries={data?.entries} isLoading={isLoading} />

				{total > PAGE_SIZE && (
					<div className="flex items-center justify-between">
						<p className="text-sm text-muted-foreground">
							Page {currentPage} of {totalPages} ({total} total entries)
						</p>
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
								disabled={offset + PAGE_SIZE >= total}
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
