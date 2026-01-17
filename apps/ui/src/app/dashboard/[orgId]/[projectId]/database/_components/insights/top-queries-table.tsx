"use client";

import { useState } from "react";

import { Badge } from "@/lib/components/badge";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Skeleton } from "@/lib/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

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

const queryTypeColors: Record<string, string> = {
	SELECT: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
	INSERT: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
	UPDATE:
		"bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
	DELETE: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
	CREATE:
		"bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200",
	DROP: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
	ALTER:
		"bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-200",
	PRAGMA: "bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200",
	OTHER: "bg-gray-100 text-gray-800 dark:bg-gray-900 dark:text-gray-200",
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
			<Card>
				<CardHeader>
					<CardTitle>Top Queries</CardTitle>
				</CardHeader>
				<CardContent>
					<Skeleton className="h-64 w-full" />
				</CardContent>
			</Card>
		);
	}

	const queries = data?.topQueries || [];

	return (
		<Card>
			<CardHeader>
				<div className="flex items-center justify-between">
					<div>
						<CardTitle>Top Queries</CardTitle>
						<CardDescription>
							Sorted by {sortLabels[sortBy].toLowerCase()}
						</CardDescription>
					</div>
					<div className="flex items-center gap-2">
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
						<Select
							value={sortBy}
							onValueChange={(v) => setSortBy(v as SortBy)}
						>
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
			</CardHeader>
			<CardContent>
				{queries.length === 0 ? (
					<div className="text-center py-8 text-muted-foreground">
						No query data available for this time period.
					</div>
				) : (
					<div className="overflow-x-auto">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead className="min-w-[300px]">Query</TableHead>
									<TableHead>Type</TableHead>
									<TableHead className="text-right">Calls</TableHead>
									<TableHead className="text-right">Avg Duration</TableHead>
									<TableHead className="text-right">Total Duration</TableHead>
									<TableHead className="text-right">Rows Read</TableHead>
									<TableHead className="text-right">Rows Written</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{queries.map((query) => (
									<TableRow
										key={query.queryHash}
										className={
											onSelectQuery
												? "cursor-pointer hover:bg-muted/50"
												: undefined
										}
										onClick={() => onSelectQuery?.(query.queryHash)}
									>
										<TableCell className="font-mono text-xs max-w-[400px]">
											<div className="truncate" title={query.queryText}>
												{query.queryText}
											</div>
										</TableCell>
										<TableCell>
											<Badge
												variant="secondary"
												className={
													queryTypeColors[query.queryType] ||
													queryTypeColors.OTHER
												}
											>
												{query.queryType}
											</Badge>
										</TableCell>
										<TableCell className="text-right font-medium">
											{formatNumber(query.totalCalls)}
										</TableCell>
										<TableCell className="text-right">
											{formatDuration(query.avgDurationMs)}
										</TableCell>
										<TableCell className="text-right">
											{formatDuration(query.totalDurationMs)}
										</TableCell>
										<TableCell className="text-right">
											{formatNumber(query.totalRowsRead)}
										</TableCell>
										<TableCell className="text-right">
											{formatNumber(query.totalRowsWritten)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				)}
			</CardContent>
		</Card>
	);
}
