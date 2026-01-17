"use client";

import { ArrowLeft } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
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
import { useApi } from "@/lib/fetch-client";

interface QueryDetailViewProps {
	orgId: string;
	databaseId: string;
	queryHash: string;
	onBack: () => void;
}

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

function formatDateTime(isoString: string): string {
	const date = new Date(isoString);
	return date.toLocaleString();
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

export function QueryDetailView({
	orgId,
	databaseId,
	queryHash,
	onBack,
}: QueryDetailViewProps) {
	const [timeRange, setTimeRange] = useState<TimeRange>("24h");
	const api = useApi();

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/org/{orgId}/db/{databaseId}/insights/query/{queryHash}",
		{
			params: {
				path: { orgId, databaseId, queryHash },
				query: { timeRange },
			},
		},
	);

	if (isLoading) {
		return (
			<div className="space-y-6">
				<div className="flex items-center gap-4">
					<Button variant="outline" size="sm" onClick={onBack}>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back
					</Button>
					<h3 className="text-lg font-semibold">Query Detail</h3>
				</div>
				<Skeleton className="h-48 w-full" />
				<Skeleton className="h-64 w-full" />
			</div>
		);
	}

	if (!data) {
		return (
			<div className="space-y-6">
				<div className="flex items-center gap-4">
					<Button variant="outline" size="sm" onClick={onBack}>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back
					</Button>
					<h3 className="text-lg font-semibold">Query Detail</h3>
				</div>
				<Card>
					<CardContent className="py-8 text-center text-muted-foreground">
						Query not found or no data available for this time period.
					</CardContent>
				</Card>
			</div>
		);
	}

	const { query, planSamples } = data;

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between">
				<div className="flex items-center gap-4">
					<Button variant="outline" size="sm" onClick={onBack}>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back
					</Button>
					<h3 className="text-lg font-semibold">Query Detail</h3>
				</div>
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
			</div>

			{/* Query Information */}
			<Card>
				<CardHeader>
					<div className="flex items-center justify-between">
						<CardTitle>Query Information</CardTitle>
						<Badge
							variant="secondary"
							className={
								queryTypeColors[query.queryType] || queryTypeColors.OTHER
							}
						>
							{query.queryType}
						</Badge>
					</div>
				</CardHeader>
				<CardContent className="space-y-4">
					{/* Query Text */}
					<div>
						<label className="text-sm font-medium text-muted-foreground">
							Query
						</label>
						<pre className="mt-1 rounded-md bg-muted p-3 text-sm font-mono overflow-x-auto whitespace-pre-wrap break-all">
							{query.queryText}
						</pre>
					</div>

					{/* Metrics Grid */}
					<div className="grid grid-cols-2 md:grid-cols-4 gap-4">
						<div>
							<label className="text-sm font-medium text-muted-foreground">
								Total Calls
							</label>
							<p className="text-2xl font-bold">
								{formatNumber(query.totalCalls)}
							</p>
						</div>
						<div>
							<label className="text-sm font-medium text-muted-foreground">
								Total Duration
							</label>
							<p className="text-2xl font-bold">
								{formatDuration(query.totalDurationMs)}
							</p>
						</div>
						<div>
							<label className="text-sm font-medium text-muted-foreground">
								Avg Duration
							</label>
							<p className="text-2xl font-bold">
								{formatDuration(query.avgDurationMs)}
							</p>
						</div>
						<div>
							<label className="text-sm font-medium text-muted-foreground">
								Max Duration
							</label>
							<p className="text-2xl font-bold">
								{formatDuration(query.maxDurationMs)}
							</p>
						</div>
						<div>
							<label className="text-sm font-medium text-muted-foreground">
								Total Rows Read
							</label>
							<p className="text-2xl font-bold">
								{formatNumber(query.totalRowsRead)}
							</p>
						</div>
						<div>
							<label className="text-sm font-medium text-muted-foreground">
								Total Rows Written
							</label>
							<p className="text-2xl font-bold">
								{formatNumber(query.totalRowsWritten)}
							</p>
						</div>
					</div>
				</CardContent>
			</Card>

			{/* Query Plan Samples */}
			<Card>
				<CardHeader>
					<CardTitle>Query Plan Samples</CardTitle>
					<CardDescription>
						Sampled query execution plans (up to 5 per minute)
					</CardDescription>
				</CardHeader>
				<CardContent>
					{planSamples.length === 0 ? (
						<div className="text-center py-8 text-muted-foreground">
							No query plan samples available for this time period.
						</div>
					) : (
						<div className="space-y-4">
							{planSamples.map((sample) => (
								<div key={sample.id} className="border rounded-lg p-4">
									<div className="flex items-center justify-between mb-3">
										<div className="flex items-center gap-4 text-sm text-muted-foreground">
											<span>{formatDateTime(sample.createdAt)}</span>
											<span>{formatDuration(sample.durationMs)}</span>
											<span>{formatNumber(sample.rowsRead)} rows read</span>
											<span>
												{formatNumber(sample.rowsWritten)} rows written
											</span>
										</div>
									</div>
									<pre className="rounded-md bg-muted p-3 text-sm font-mono overflow-x-auto whitespace-pre">
										{sample.queryPlan}
									</pre>
								</div>
							))}
						</div>
					)}
				</CardContent>
			</Card>
		</div>
	);
}
