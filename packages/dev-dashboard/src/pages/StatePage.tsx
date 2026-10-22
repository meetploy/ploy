import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useState } from "react";
import { useParams } from "react-router-dom";

import { EmptyState, LoadingState, PageHeader } from "@/components/shared";
import { fetchStateEntries, type StateEntry } from "@/lib/api";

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

function StateEntriesTable({
	entries,
	isLoading,
}: {
	entries: StateEntry[] | undefined;
	isLoading: boolean;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>State Entries</CardTitle>
				<CardDescription>
					Key-value entries in this state store (auto-refreshes every 5 seconds)
				</CardDescription>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<LoadingState />
				) : !entries?.length ? (
					<EmptyState>No entries in this state store</EmptyState>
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
	);
}

export function StatePage() {
	const { binding } = useParams<{ binding: string }>();
	const bindingName = binding || "";
	const [offset, setOffset] = useState(0);
	const [search, setSearch] = useState("");
	const [searchInput, setSearchInput] = useState("");

	const { data, isLoading } = useQuery({
		queryKey: ["stateEntries", bindingName, offset, search],
		queryFn: () => fetchStateEntries(bindingName, PAGE_SIZE, offset, search),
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
				<PageHeader title={`State: ${bindingName}`} />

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

				<StateEntriesTable entries={data?.entries} isLoading={isLoading} />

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
