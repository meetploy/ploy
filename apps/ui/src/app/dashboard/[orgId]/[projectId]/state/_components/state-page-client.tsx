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

interface StateBinding {
	id: string;
	bindingName: string;
	stateId: string;
	stateName: string;
}

interface StateEntry {
	key: string;
	value: string;
}

interface StatePageClientProps {
	projectId: string;
	bindings: StateBinding[];
}

const PAGE_SIZE = 20;

export function StatePageClient({ projectId, bindings }: StatePageClientProps) {
	const config = useAppConfig();
	const [selectedStateId, setSelectedStateId] = useState<string>(
		bindings[0]?.stateId || "",
	);
	const [offset, setOffset] = useState(0);
	const [search, setSearch] = useState("");
	const [searchInput, setSearchInput] = useState("");

	const currentBinding = bindings.find((b) => b.stateId === selectedStateId);

	const { data: entriesData, isLoading: entriesLoading } = useQuery({
		queryKey: [
			"projectStateEntries",
			projectId,
			selectedStateId,
			offset,
			search,
		],
		queryFn: async () => {
			const url = new URL(
				`${config.apiUrl}/projects/${projectId}/states/${selectedStateId}/entries`,
			);
			url.searchParams.set("limit", String(PAGE_SIZE));
			url.searchParams.set("offset", String(offset));
			if (search) {
				url.searchParams.set("search", search);
			}
			const res = await fetch(url.toString(), { credentials: "include" });
			return await res.json();
		},
		enabled: !!selectedStateId,
		refetchInterval: 5000,
	});

	const entries = (entriesData?.entries as StateEntry[]) || [];
	const total = entriesData?.total ?? 0;
	const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
	const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

	const handleSearch = (e: React.FormEvent) => {
		e.preventDefault();
		setSearch(searchInput);
		setOffset(0);
	};

	const handleStateChange = (stateId: string) => {
		setSelectedStateId(stateId);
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
							State
						</h1>
						{currentBinding && (
							<div className="flex items-center gap-6 mt-2 text-sm dark:text-gray-500 text-gray-600 font-medium">
								<span>
									Store:{" "}
									<code className="font-mono">{currentBinding.stateName}</code>
								</span>
							</div>
						)}
					</div>

					{bindings.length >= 1 && (
						<div className="w-full md:w-64">
							<div className="flex items-center gap-3">
								<span className="text-sm dark:text-gray-400 text-gray-500">
									State:
								</span>
								<Select
									value={selectedStateId}
									onValueChange={handleStateChange}
								>
									<SelectTrigger className="flex-1 dark:bg-[#1a1a1a] bg-white dark:border-white/[0.08] border-gray-200">
										<div className="flex items-center gap-2">
											<span className="text-sm font-medium dark:text-white text-gray-900">
												{currentBinding?.stateName || "Select state"}
											</span>
											<span className="text-xs dark:text-gray-600 text-gray-400 uppercase tracking-wider">
												({currentBinding?.bindingName || ""})
											</span>
										</div>
									</SelectTrigger>
									<SelectContent>
										{bindings.map((binding) => (
											<SelectItem key={binding.id} value={binding.stateId}>
												{binding.stateName}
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

				{/* Metrics */}
				<div className="grid gap-4 md:grid-cols-2">
					<Card>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">
								Total Entries
							</CardTitle>
							<Search className="h-4 w-4 text-muted-foreground" />
						</CardHeader>
						<CardContent>
							<div className="text-2xl font-bold">
								{entriesLoading ? "..." : total}
							</div>
						</CardContent>
					</Card>
				</div>

				{/* Search */}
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

				{/* Entries Table */}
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

				{/* Pagination */}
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
