"use client";

import {
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	FileJson,
	FileSpreadsheet,
	Search,
	X,
} from "lucide-react";
import { useMemo, useState } from "react";

import { Time } from "@/components/time";
import { GlassContainer } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export type ColumnType = "string" | "bool" | "date" | "number";

export interface ColumnDefinition {
	key: string;
	label: string;
	type?: ColumnType;
}

type SortConfig = {
	key: string;
	direction: "asc" | "desc";
} | null;

export interface SqlResultsMeta {
	duration: number;
	rows_read: number;
	rows_written: number;
}

export interface SqlResultsTableProps {
	results: Record<string, unknown>[];
	meta?: SqlResultsMeta;
	columns?: ColumnDefinition[];
	error?: string;
	title?: string;
	pageSize?: number;
	onExportCsv?: () => void;
	onExportJson?: () => void;
	// Server-side pagination props
	serverPagination?: {
		total: number;
		offset: number;
		limit: number;
		onPageChange: (offset: number) => void;
	};
}

function formatDuration(ms: number): string {
	if (ms < 1000) {
		return `${ms.toFixed(2)}ms`;
	}
	return `${(ms / 1000).toFixed(2)}s`;
}

function isDateValue(value: unknown): boolean {
	if (typeof value !== "string") {
		return false;
	}
	// Check for common date patterns
	const datePatterns = [
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, // ISO format
		/^\d{4}-\d{2}-\d{2}$/, // Date only
	];
	return datePatterns.some((pattern) => pattern.test(value));
}

/**
 * Check if a column name suggests it contains date/timestamp values.
 * Matches columns that:
 * - Contain "created", "date", "updated" (case-insensitive)
 * - End with "At" or "_at"
 */
function isDateColumnName(columnName: string): boolean {
	const lowerName = columnName.toLowerCase();
	// Check for common date-related keywords
	if (
		lowerName.includes("created") ||
		lowerName.includes("date") ||
		lowerName.includes("updated")
	) {
		return true;
	}
	// Check for common suffix patterns (createdAt, created_at, etc.)
	if (columnName.endsWith("At") || lowerName.endsWith("_at")) {
		return true;
	}
	return false;
}

function inferColumnType(
	key: string,
	results: Record<string, unknown>[],
): ColumnType {
	// Find first non-null value to infer type
	for (const row of results) {
		const value = row[key];
		if (value === null || value === undefined) {
			continue;
		}

		if (typeof value === "boolean") {
			return "bool";
		}
		// Check if the column name suggests it's a date field and value is numeric
		if (typeof value === "number" && isDateColumnName(key)) {
			return "date";
		}
		if (typeof value === "number") {
			return "number";
		}
		if (isDateValue(value)) {
			return "date";
		}
		return "string";
	}
	return "string";
}

export function SqlResultsTable({
	results: rawResults,
	meta,
	columns: providedColumns,
	error,
	title = "Results",
	pageSize = 25,
	onExportCsv,
	onExportJson,
	serverPagination,
}: SqlResultsTableProps) {
	const results = rawResults ?? [];
	const [searchQuery, setSearchQuery] = useState("");
	const [sortConfig, setSortConfig] = useState<SortConfig>(null);
	const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
	const [currentPage, setCurrentPage] = useState(1);

	// Server-side pagination calculations
	const isServerPaginated = !!serverPagination;
	const serverCurrentPage = serverPagination
		? Math.floor(serverPagination.offset / serverPagination.limit) + 1
		: 1;
	const serverTotalPages = serverPagination
		? Math.ceil(serverPagination.total / serverPagination.limit)
		: 1;

	// Infer columns from data if not provided
	const columns = useMemo(() => {
		if (providedColumns) {
			return providedColumns;
		}
		if (results.length === 0) {
			return [];
		}

		return Object.keys(results[0]).map((key) => ({
			key,
			label: key,
			type: inferColumnType(key, results),
		}));
	}, [providedColumns, results]);

	// Filter data based on search
	const filteredData = useMemo(() => {
		if (!searchQuery) {
			return results;
		}
		return results.filter((row) =>
			Object.values(row).some((val) =>
				String(val).toLowerCase().includes(searchQuery.toLowerCase()),
			),
		);
	}, [results, searchQuery]);

	// Sort data
	const sortedData = useMemo(() => {
		if (!sortConfig) {
			return filteredData;
		}
		return [...filteredData].sort((a, b) => {
			const aVal = a[sortConfig.key];
			const bVal = b[sortConfig.key];
			if (aVal === null || aVal === undefined) {
				return 1;
			}
			if (bVal === null || bVal === undefined) {
				return -1;
			}
			if (aVal < bVal) {
				return sortConfig.direction === "asc" ? -1 : 1;
			}
			if (aVal > bVal) {
				return sortConfig.direction === "asc" ? 1 : -1;
			}
			return 0;
		});
	}, [filteredData, sortConfig]);

	// Pagination
	const totalPages = Math.ceil(sortedData.length / pageSize);
	const paginatedData = useMemo(() => {
		const startIndex = (currentPage - 1) * pageSize;
		return sortedData.slice(startIndex, startIndex + pageSize);
	}, [sortedData, currentPage, pageSize]);

	// Reset to page 1 when search or sort changes
	useMemo(() => {
		setCurrentPage(1);
	}, [searchQuery, sortConfig]);

	const handleSort = (key: string) => {
		setSortConfig((current) => {
			if (current?.key === key) {
				return current.direction === "asc" ? { key, direction: "desc" } : null;
			}
			return { key, direction: "asc" };
		});
	};

	const toggleSelectAll = () => {
		if (selectedRows.size === paginatedData.length) {
			setSelectedRows(new Set());
		} else {
			setSelectedRows(new Set(paginatedData.map((_, idx) => idx)));
		}
	};

	const toggleRow = (idx: number) => {
		const newSelected = new Set(selectedRows);
		if (newSelected.has(idx)) {
			newSelected.delete(idx);
		} else {
			newSelected.add(idx);
		}
		setSelectedRows(newSelected);
	};

	const renderCell = (row: Record<string, unknown>, col: ColumnDefinition) => {
		const value = row[col.key];

		if (value === null || value === undefined) {
			return (
				<span className="text-xs italic dark:text-gray-600 text-gray-400">
					NULL
				</span>
			);
		}

		const colType = col.type ?? "string";

		switch (colType) {
			case "bool":
				return value === true ? (
					<div className="flex items-center justify-center w-6 h-6 rounded-full dark:bg-white/[0.06] bg-black/[0.04] dark:text-gray-300 text-gray-700">
						<Check className="w-3.5 h-3.5" />
					</div>
				) : (
					<div className="flex items-center justify-center w-6 h-6 rounded-full dark:bg-white/[0.06] bg-black/[0.04] dark:text-gray-300 text-gray-700">
						<X className="w-3.5 h-3.5" />
					</div>
				);
			case "date":
				// Pass rawValue when it's a numeric timestamp for display on hover
				return (
					<Time
						timestamp={value as string | number}
						rawValue={typeof value === "number" ? value : undefined}
					/>
				);
			case "number":
				return (
					<span className="text-sm font-mono dark:text-gray-300 text-gray-700">
						{typeof value === "number"
							? value.toLocaleString()
							: JSON.stringify(value)}
					</span>
				);
			default:
				if (typeof value === "object") {
					return (
						<span className="text-sm font-mono dark:text-gray-300 text-gray-700">
							{JSON.stringify(value)}
						</span>
					);
				}
				return (
					<span className="text-sm dark:text-gray-300 text-gray-700">
						{typeof value === "object"
							? JSON.stringify(value)
							: String(value as string | number | boolean)}
					</span>
				);
		}
	};

	if (error) {
		return (
			<GlassContainer
				rounded="2xl"
				shadow="lg"
				className="border-red-500/30 dark:border-red-500/20"
			>
				<div className="p-5 border-b dark:border-white/[0.08] border-gray-200">
					<h2 className="text-lg font-semibold text-red-500">Query Error</h2>
				</div>
				<div className="p-5">
					<p className="font-mono text-sm text-red-500">{error}</p>
				</div>
			</GlassContainer>
		);
	}

	return (
		<GlassContainer rounded="2xl" shadow="lg" className="flex flex-col">
			{/* Toolbar */}
			<div className="p-5 border-b dark:border-white/[0.08] border-gray-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
				<div className="flex items-center gap-3">
					<h2 className="text-lg font-semibold dark:text-white text-gray-900">
						{title}
					</h2>
					{meta && (
						<span className="px-2 py-0.5 rounded-full text-xs font-medium bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20">
							{formatDuration(meta.duration)}
						</span>
					)}
					<span className="text-sm dark:text-gray-500 text-gray-500">
						{results.length} row{results.length !== 1 ? "s" : ""}
					</span>
				</div>

				<div className="flex items-center gap-3">
					<div className="relative group">
						<Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 group-focus-within:text-blue-500 transition-colors" />
						<input
							type="text"
							placeholder="Search results..."
							value={searchQuery}
							onChange={(e) => {
								setSearchQuery(e.target.value);
							}}
							className="pl-9 pr-4 py-2 rounded-lg text-sm bg-gray-100 dark:bg-white/[0.06] border border-transparent focus:bg-white dark:focus:bg-black focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none transition-all w-full sm:w-64 dark:text-white text-gray-900 placeholder-gray-500"
						/>
					</div>

					{(onExportCsv ?? onExportJson) && (
						<div className="flex items-center gap-2 border-l dark:border-white/[0.08] border-gray-200 pl-3 ml-1">
							{onExportCsv && (
								<button
									onClick={onExportCsv}
									className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-white/[0.06] text-gray-500 dark:text-gray-400 transition-colors"
									title="Export CSV"
								>
									<FileSpreadsheet className="w-4 h-4" />
								</button>
							)}
							{onExportJson && (
								<button
									onClick={onExportJson}
									className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-white/[0.06] text-gray-500 dark:text-gray-400 transition-colors"
									title="Export JSON"
								>
									<FileJson className="w-4 h-4" />
								</button>
							)}
						</div>
					)}
				</div>
			</div>

			{/* Table */}
			<div className="overflow-x-auto overflow-y-visible">
				<table className="w-full text-left border-collapse font-mono">
					<thead>
						<tr className="border-b dark:border-white/[0.08] border-gray-200 bg-gray-50/50 dark:bg-white/[0.02]">
							<th className="p-4 w-12">
								<input
									type="checkbox"
									checked={
										selectedRows.size === paginatedData.length &&
										paginatedData.length > 0
									}
									onChange={toggleSelectAll}
									className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 bg-transparent"
								/>
							</th>
							{columns.map((col) => (
								<th
									key={col.key}
									className="p-4 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 cursor-pointer hover:text-blue-500 dark:hover:text-blue-400 transition-colors select-none group"
									onClick={() => {
										handleSort(col.key);
									}}
								>
									<div className="flex items-center gap-1">
										{col.label}
										<div
											className={cn(
												"flex flex-col opacity-0 group-hover:opacity-50",
												sortConfig?.key === col.key && "opacity-100",
											)}
										>
											<ChevronUp
												className={cn(
													"w-2 h-2",
													sortConfig?.key === col.key &&
														sortConfig.direction === "asc" &&
														"text-blue-500",
												)}
											/>
											<ChevronDown
												className={cn(
													"w-2 h-2",
													sortConfig?.key === col.key &&
														sortConfig.direction === "desc" &&
														"text-blue-500",
												)}
											/>
										</div>
									</div>
								</th>
							))}
						</tr>
					</thead>
					<tbody className="divide-y dark:divide-white/[0.04] divide-gray-100">
						{paginatedData.length > 0 ? (
							paginatedData.map((row, idx) => (
								<tr
									key={idx}
									className={cn(
										"group transition-colors",
										selectedRows.has(idx)
											? "bg-blue-50/50 dark:bg-blue-500/10"
											: "hover:bg-gray-50 dark:hover:bg-white/[0.02]",
									)}
								>
									<td className="p-4">
										<input
											type="checkbox"
											checked={selectedRows.has(idx)}
											onChange={() => {
												toggleRow(idx);
											}}
											className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 bg-transparent"
										/>
									</td>
									{columns.map((col) => (
										<td
											key={`${String(idx)}-${col.key}`}
											className="p-4 whitespace-nowrap"
										>
											{renderCell(row, col)}
										</td>
									))}
								</tr>
							))
						) : (
							<tr>
								<td
									colSpan={columns.length + 1}
									className="p-8 text-center text-gray-500 dark:text-gray-400"
								>
									{searchQuery
										? `No results found matching "${searchQuery}"`
										: "Query executed successfully. No rows returned."}
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</div>

			{/* Footer */}
			<div className="p-4 border-t dark:border-white/[0.08] border-gray-200 flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
				<div>
					{isServerPaginated ? (
						<>
							Showing{" "}
							<span className="font-medium dark:text-white text-gray-900">
								{serverPagination.offset + 1}
							</span>
							-
							<span className="font-medium dark:text-white text-gray-900">
								{Math.min(
									serverPagination.offset + results.length,
									serverPagination.total,
								)}
							</span>{" "}
							of{" "}
							<span className="font-medium dark:text-white text-gray-900">
								{serverPagination.total}
							</span>{" "}
							total
						</>
					) : (
						<>
							Showing{" "}
							<span className="font-medium dark:text-white text-gray-900">
								{paginatedData.length}
							</span>{" "}
							of{" "}
							<span className="font-medium dark:text-white text-gray-900">
								{sortedData.length}
							</span>{" "}
							results
						</>
					)}
					{selectedRows.size > 0 && (
						<span className="ml-3 text-blue-500 font-medium">
							{selectedRows.size} row{selectedRows.size !== 1 ? "s" : ""}{" "}
							selected
						</span>
					)}
				</div>

				{/* Server-side Pagination */}
				{isServerPaginated && serverTotalPages > 1 && (
					<div className="flex items-center gap-2">
						<button
							onClick={() => {
								serverPagination.onPageChange(
									Math.max(0, serverPagination.offset - serverPagination.limit),
								);
							}}
							disabled={serverCurrentPage === 1}
							className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
						>
							<ChevronLeft className="w-4 h-4" />
						</button>

						<div className="flex items-center gap-1">
							{Array.from({ length: Math.min(serverTotalPages, 5) }, (_, i) => {
								let page: number;
								if (serverTotalPages <= 5) {
									page = i + 1;
								} else if (serverCurrentPage <= 3) {
									page = i + 1;
								} else if (serverCurrentPage >= serverTotalPages - 2) {
									page = serverTotalPages - 4 + i;
								} else {
									page = serverCurrentPage - 2 + i;
								}
								return (
									<button
										key={page}
										onClick={() => {
											serverPagination.onPageChange(
												(page - 1) * serverPagination.limit,
											);
										}}
										className={cn(
											"px-2.5 py-1 rounded-lg font-medium transition-colors",
											serverCurrentPage === page
												? "bg-blue-500/10 text-blue-600 dark:text-blue-400"
												: "hover:bg-gray-100 dark:hover:bg-white/[0.06]",
										)}
									>
										{page}
									</button>
								);
							})}
						</div>

						<button
							onClick={() => {
								serverPagination.onPageChange(
									serverPagination.offset + serverPagination.limit,
								);
							}}
							disabled={serverCurrentPage === serverTotalPages}
							className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
						>
							<ChevronRight className="w-4 h-4" />
						</button>
					</div>
				)}

				{/* Client-side Pagination */}
				{!isServerPaginated && totalPages > 1 && (
					<div className="flex items-center gap-2">
						<button
							onClick={() => {
								setCurrentPage((p) => Math.max(1, p - 1));
							}}
							disabled={currentPage === 1}
							className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
						>
							<ChevronLeft className="w-4 h-4" />
						</button>

						<div className="flex items-center gap-1">
							{Array.from({ length: Math.min(totalPages, 5) }, (_, i) => {
								// Show pages around current page
								let page: number;
								if (totalPages <= 5) {
									page = i + 1;
								} else if (currentPage <= 3) {
									page = i + 1;
								} else if (currentPage >= totalPages - 2) {
									page = totalPages - 4 + i;
								} else {
									page = currentPage - 2 + i;
								}
								return (
									<button
										key={page}
										onClick={() => {
											setCurrentPage(page);
										}}
										className={cn(
											"px-2.5 py-1 rounded-lg font-medium transition-colors",
											currentPage === page
												? "bg-blue-500/10 text-blue-600 dark:text-blue-400"
												: "hover:bg-gray-100 dark:hover:bg-white/[0.06]",
										)}
									>
										{page}
									</button>
								);
							})}
						</div>

						<button
							onClick={() => {
								setCurrentPage((p) => Math.min(totalPages, p + 1));
							}}
							disabled={currentPage === totalPages}
							className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/[0.06] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
						>
							<ChevronRight className="w-4 h-4" />
						</button>
					</div>
				)}
			</div>
		</GlassContainer>
	);
}
