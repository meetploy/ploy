"use client";

import { useState } from "react";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Skeleton } from "@/lib/components/skeleton";
import { useApi } from "@/lib/fetch-client";

import { GlassContainer, Tag } from "@meetploy/storybook";

interface TopQueriesTableProps {
	orgId: string;
	databaseId: string;
	onSelectQuery?: (queryHash: string) => void;
}

type SortBy = "calls" | "duration" | "rowsRead" | "rowsWritten";
type TimeRange = "24h" | "7d" | "30d";

function formatDuration(ms: number): string {
	if (ms < 1000) {
		return `${ms.toFixed(1)}ms`;
	}
	if (ms < 60000) {
		return `${(ms / 1000).toFixed(2)}s`;
	}
	return `${(ms / 60000).toFixed(2)}m`;
}

function formatNumber(num: number): string {
	if (num >= 1000000) {
		return `${(num / 1000000).toFixed(2)}M`;
	}
	if (num >= 1000) {
		return `${(num / 1000).toFixed(2)}K`;
	}
	return num.toLocaleString();
}

const queryTypeVariants: Record<
	string,
	| "default"
	| "success"
	| "error"
	| "warning"
	| "purple"
	| "blue"
	| "orange"
	| "emerald"
> = {
	SELECT: "blue",
	INSERT: "emerald",
	UPDATE: "warning",
	DELETE: "error",
	CREATE: "purple",
	DROP: "error",
	ALTER: "orange",
	PRAGMA: "default",
	OTHER: "default",
};

export function TopQueriesTable({
	orgId,
	databaseId,
	onSelectQuery,
}: TopQueriesTableProps) {
	const [timeRange, setTimeRange] = useState<TimeRange>("24h");
	const [sortBy, setSortBy] = useState<SortBy>("duration");
	const api = useApi();

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/org/{orgId}/db/{databaseId}/insights",
		{
			params: {
				path: { orgId, databaseId },
				query: { timeRange, sortBy, limit: "25" },
			},
		},
	);

	const sortLabels: Record<SortBy, string> = {
		calls: "Times Called",
		duration: "Total Duration",
		rowsRead: "Rows Read",
		rowsWritten: "Rows Written",
	};

	if (isLoading) {
		return (
			<GlassContainer rounded="2xl" shadow="lg" className="p-6">
				<div className="flex items-center justify-between mb-6">
					<div>
						<h3 className="text-lg font-semibold mb-1">Top Queries</h3>
					</div>
				</div>
				<Skeleton className="h-64 w-full" />
			</GlassContainer>
		);
	}

	const queries = data?.topQueries || [];

	return (
		<GlassContainer rounded="2xl" shadow="lg" className="p-6">
			<div className="flex items-center justify-between mb-6">
				<div>
					<h3 className="text-lg font-semibold mb-1">Top Queries</h3>
					<p className="text-sm dark:text-gray-500 text-gray-500">
						Sorted by {sortLabels[sortBy].toLowerCase()}
					</p>
				</div>
				<div className="flex items-center gap-3">
					<Select
						value={timeRange}
						onValueChange={(v) => setTimeRange(v as TimeRange)}
					>
						<SelectTrigger className="w-[140px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="24h">Last 24 hours</SelectItem>
							<SelectItem value="7d">Last 7 days</SelectItem>
							<SelectItem value="30d">Last 30 days</SelectItem>
						</SelectContent>
					</Select>
					<Select value={sortBy} onValueChange={(v) => setSortBy(v as SortBy)}>
						<SelectTrigger className="w-[160px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="duration">Total Duration</SelectItem>
							<SelectItem value="calls">Times Called</SelectItem>
							<SelectItem value="rowsRead">Rows Read</SelectItem>
							<SelectItem value="rowsWritten">Rows Written</SelectItem>
						</SelectContent>
					</Select>
				</div>
			</div>

			{queries.length === 0 ? (
				<div className="text-center py-8 text-muted-foreground">
					No query data available for this time period.
				</div>
			) : (
				<div className="w-full overflow-x-auto">
					<table className="w-full text-left border-collapse">
						<thead>
							<tr className="border-b dark:border-white/[0.08] border-gray-200">
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider w-1/3">
									Query
								</th>
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider text-right">
									Type
								</th>
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider text-right">
									Calls
								</th>
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider text-right">
									Avg Duration
								</th>
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider text-right">
									Total Duration
								</th>
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider text-right">
									Rows Read
								</th>
								<th className="py-3 px-4 text-xs font-medium dark:text-gray-400 text-gray-500 uppercase tracking-wider text-right">
									Rows Written
								</th>
							</tr>
						</thead>
						<tbody>
							{queries.map((query) => (
								<tr
									key={query.queryHash}
									className={`group border-b dark:border-white/[0.04] border-gray-100 last:border-0 hover:bg-white/[0.02] dark:hover:bg-white/[0.02] transition-colors ${
										onSelectQuery ? "cursor-pointer" : ""
									}`}
									onClick={() => onSelectQuery?.(query.queryHash)}
								>
									<td className="py-4 px-4">
										<code
											className="text-sm font-mono dark:text-gray-300 text-gray-700 block truncate max-w-md"
											title={query.queryText}
										>
											{query.queryText}
										</code>
									</td>
									<td className="py-4 px-4 text-right">
										<div className="flex justify-end">
											<Tag
												variant={
													queryTypeVariants[query.queryType] ||
													queryTypeVariants.OTHER
												}
											>
												{query.queryType}
											</Tag>
										</div>
									</td>
									<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-700 text-right">
										{formatNumber(query.totalCalls)}
									</td>
									<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-700 text-right">
										{formatDuration(query.avgDurationMs)}
									</td>
									<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-700 text-right">
										{formatDuration(query.totalDurationMs)}
									</td>
									<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-700 text-right">
										{formatNumber(query.totalRowsRead)}
									</td>
									<td className="py-4 px-4 text-sm dark:text-gray-300 text-gray-700 text-right">
										{formatNumber(query.totalRowsWritten)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</GlassContainer>
	);
}
