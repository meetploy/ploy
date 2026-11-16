import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import { useState } from "react";
import { useParams } from "react-router-dom";

import {
	EmptyState,
	LoadingState,
	MetricCard,
	PageHeader,
} from "@/components/shared";
import {
	fetchFileStorageEntries,
	fileStorageDownloadUrl,
	type FileStorageEntry,
} from "@/lib/api";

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

const PAGE_SIZE = 20;

function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KB`;
	}
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function FileStorageEntriesTable({
	bindingName,
	entries,
	isLoading,
}: {
	bindingName: string;
	entries: FileStorageEntry[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Files</CardTitle>
				<CardDescription>
					Stored files with metadata (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !entries?.length ? (
					<EmptyState>No files in this storage</EmptyState>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Key</TableHead>
								<TableHead>Size</TableHead>
								<TableHead>Content Type</TableHead>
								<TableHead>Created At</TableHead>
								<TableHead className="w-[1%]" />
							</TableRow>
						</TableHeader>
						<TableBody>
							{entries.map((entry) => (
								<TableRow key={entry.key}>
									<TableCell className="font-mono text-sm">
										{entry.key}
									</TableCell>
									<TableCell className="text-sm text-muted-foreground">
										{formatSize(entry.size)}
									</TableCell>
									<TableCell className="font-mono text-xs text-muted-foreground">
										{entry.contentType}
									</TableCell>
									<TableCell className="text-sm text-muted-foreground">
										{entry.createdAt}
									</TableCell>
									<TableCell>
										<Button
											variant="ghost"
											size="icon-sm"
											render={
												<a
													href={fileStorageDownloadUrl(bindingName, entry.key)}
													download
													aria-label={`Download ${entry.key}`}
												/>
											}
										>
											<Download className="h-4 w-4" />
										</Button>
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

export function FileStoragePage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";
	const [offset, setOffset] = useState(0);

	const { data, isLoading } = useQuery({
		queryKey: ["fileStorageEntries", bindingName, offset],
		queryFn: () => fetchFileStorageEntries(bindingName, PAGE_SIZE, offset),
		enabled: !!bindingName,
		refetchInterval: 5000,
	});

	const total = data?.total ?? 0;
	const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
	const totalPages = Math.ceil(total / PAGE_SIZE);

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<PageHeader title={`File Storage: ${bindingName}`} />

				<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
					<MetricCard title="Total Files" value={total} />
				</div>

				<FileStorageEntriesTable
					bindingName={bindingName}
					entries={data?.entries}
					isLoading={isLoading}
				/>

				{total > PAGE_SIZE && (
					<div className="flex items-center justify-between">
						<p className="text-sm text-muted-foreground">
							Page {currentPage} of {totalPages}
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
