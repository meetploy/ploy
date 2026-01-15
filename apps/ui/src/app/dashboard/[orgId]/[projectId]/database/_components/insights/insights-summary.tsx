"use client";

import { Clock, Database, Hash, RefreshCw, Rows3 } from "lucide-react";
import { useState } from "react";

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

interface InsightsSummaryProps {
	orgId: string;
	databaseId: string;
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

export function InsightsSummary({ orgId, databaseId }: InsightsSummaryProps) {
	const [timeRange, setTimeRange] = useState<TimeRange>("24h");
	const api = useApi();

	const { data, isLoading, refetch, isFetching } = api.useQuery(
		"get",
		"/orgs/org/{orgId}/db/{databaseId}/insights",
		{
			params: {
				path: { orgId, databaseId },
				query: { timeRange },
			},
		},
	);

	const timeRangeLabels: Record<TimeRange, string> = {
		"24h": "Last 24 hours",
		"7d": "Last 7 days",
		"30d": "Last 30 days",
	};

	if (isLoading) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Summary</CardTitle>
				</CardHeader>
				<CardContent>
					<Skeleton className="h-24 w-full" />
				</CardContent>
			</Card>
		);
	}

	const summary = data?.summary;

	return (
		<Card>
			<CardHeader>
				<div className="flex items-center justify-between">
					<div>
						<CardTitle>Summary</CardTitle>
						<CardDescription>{timeRangeLabels[timeRange]}</CardDescription>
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
						<Button
							variant="outline"
							size="icon"
							onClick={() => refetch()}
							disabled={isFetching}
						>
							<RefreshCw
								className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`}
							/>
						</Button>
					</div>
				</div>
			</CardHeader>
			<CardContent>
				<div className="grid grid-cols-2 md:grid-cols-5 gap-4">
					<div className="space-y-1">
						<div className="flex items-center gap-1 text-sm text-muted-foreground">
							<Database className="h-4 w-4" />
							Total Queries
						</div>
						<p className="text-2xl font-bold">
							{formatNumber(summary?.totalQueries || 0)}
						</p>
					</div>
					<div className="space-y-1">
						<div className="flex items-center gap-1 text-sm text-muted-foreground">
							<Hash className="h-4 w-4" />
							Unique Queries
						</div>
						<p className="text-2xl font-bold">
							{formatNumber(summary?.uniqueQueries || 0)}
						</p>
					</div>
					<div className="space-y-1">
						<div className="flex items-center gap-1 text-sm text-muted-foreground">
							<Clock className="h-4 w-4" />
							Total Time
						</div>
						<p className="text-2xl font-bold">
							{formatDuration(summary?.totalDurationMs || 0)}
						</p>
					</div>
					<div className="space-y-1">
						<div className="flex items-center gap-1 text-sm text-muted-foreground">
							<Rows3 className="h-4 w-4" />
							Rows Read
						</div>
						<p className="text-2xl font-bold">
							{formatNumber(summary?.totalRowsRead || 0)}
						</p>
					</div>
					<div className="space-y-1">
						<div className="flex items-center gap-1 text-sm text-muted-foreground">
							<Rows3 className="h-4 w-4" />
							Rows Written
						</div>
						<p className="text-2xl font-bold">
							{formatNumber(summary?.totalRowsWritten || 0)}
						</p>
					</div>
				</div>
			</CardContent>
		</Card>
	);
}
