"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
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
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

interface FileStorageBinding {
	id: string;
	bindingName: string;
	fileStorageId: string;
	fileStorageName: string;
}

interface FileStorageEntry {
	key: string;
	size: number;
	contentType: string;
}

interface FileStoragePageClientProps {
	projectId: string;
	bindings: FileStorageBinding[];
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

export function FileStoragePageClient({
	projectId,
	bindings,
}: FileStoragePageClientProps) {
	const config = useAppConfig();
	const [selectedFsId, setSelectedFsId] = useState<string>(
		bindings[0]?.fileStorageId || "",
	);
	const [offset, setOffset] = useState(0);
	const [search, setSearch] = useState("");
	const [searchInput, setSearchInput] = useState("");

	const currentBinding = bindings.find((b) => b.fileStorageId === selectedFsId);

	const { data: entriesData, isLoading: entriesLoading } = useQuery({
		queryKey: [
			"projectFileStorageEntries",
			projectId,
			selectedFsId,
			offset,
			search,
		],
		queryFn: async () => {
			const url = new URL(
				`${config.apiUrl}/projects/${projectId}/file-storages/${selectedFsId}/entries`,
			);
			url.searchParams.set("limit", String(PAGE_SIZE));
			url.searchParams.set("offset", String(offset));
			if (search) {
				url.searchParams.set("search", search);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!selectedFsId,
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

	const handleFsChange = (fsId: string) => {
		setSelectedFsId(fsId);
		setOffset(0);
		setSearch("");
		setSearchInput("");
	};

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-8 pt-6">
				{/* Header Section */}
				<header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
					<div>
						<h1 className="text-3xl font-bold dark:text-white text-gray-900 tracking-tight">
							File Storage
						</h1>
						{currentBinding && (
							<div className="flex items-center gap-6 mt-2 text-sm dark:text-gray-500 text-gray-600 font-medium">
								<span>
									Storage:{" "}
									<code className="font-mono">
										{currentBinding.fileStorageName}
									</code>
								</span>
							</div>
						)}
					</div>

					{bindings.length >= 1 && (
						<div className="w-full md:w-64">
							<div className="flex items-center gap-3">
								<span className="text-sm dark:text-gray-400 text-gray-500">
									File Storage:
								</span>
								<Select value={selectedFsId} onValueChange={handleFsChange}>
									<SelectTrigger className="flex-1 dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200">
										<div className="flex items-center gap-2">
											<span className="text-sm font-medium dark:text-white text-gray-900">
												{currentBinding?.fileStorageName ||
													"Select file storage"}
											</span>
											<span className="text-xs dark:text-gray-600 text-gray-400 uppercase tracking-wider">
												({currentBinding?.bindingName || ""})
											</span>
										</div>
									</SelectTrigger>
									<SelectContent>
										{bindings.map((binding) => (
											<SelectItem
												key={binding.id}
												value={binding.fileStorageId}
											>
												{binding.fileStorageName}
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

				{/* Search */}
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

				{/* Entries Table */}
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

				{/* Pagination */}
				{(offset > 0 || hasMore) && (
					<div className="flex items-center justify-between">
						<p className="text-sm text-muted-foreground">Page {currentPage}</p>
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
			</div>
		</div>
	);
}
