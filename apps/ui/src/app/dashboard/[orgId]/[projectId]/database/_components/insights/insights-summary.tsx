"use client";

import {
	Clock,
	Database,
	Edit,
	Hash,
	LayoutList,
	RefreshCw,
} from "lucide-react";
import { useState } from "react";

import { Button } from "@/lib/components/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { Skeleton } from "@/lib/components/skeleton";
import { useApi } from "@/lib/fetch-client";

import { GlassContainer } from "@meetploy/storybook";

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
			<GlassContainer rounded="2xl" shadow="lg" className="p-6">
				<div className="flex items-center justify-between mb-8">
					<div>
						<h3 className="text-lg font-semibold mb-1">Summary</h3>
					</div>
				</div>
				<Skeleton className="h-24 w-full" />
			</GlassContainer>
		);
	}

	const summary = data?.summary;

	return (
		<GlassContainer rounded="2xl" shadow="lg" className="p-6">
			<div className="flex items-center justify-between mb-8">
				<div>
					<h3 className="text-lg font-semibold mb-1">Summary</h3>
					<p className="text-sm dark:text-gray-500 text-gray-500">
						{timeRangeLabels[timeRange]}
					</p>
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

			<div className="grid grid-cols-2 md:grid-cols-5 gap-8">
				<MetricCard
					label="Total Queries"
					value={formatNumber(summary?.totalQueries || 0)}
					icon={Database}
				/>
				<MetricCard
					label="Unique Queries"
					value={formatNumber(summary?.uniqueQueries || 0)}
					icon={Hash}
				/>
				<MetricCard
					label="Total Time"
					value={formatDuration(summary?.totalDurationMs || 0)}
					icon={Clock}
				/>
				<MetricCard
					label="Rows Read"
					value={formatNumber(summary?.totalRowsRead || 0)}
					icon={LayoutList}
				/>
				<MetricCard
					label="Rows Written"
					value={formatNumber(summary?.totalRowsWritten || 0)}
					icon={Edit}
				/>
			</div>
		</GlassContainer>
	);
}

interface MetricCardProps {
	label: string;
	value: string;
	icon: React.ElementType;
}

function MetricCard({ label, value, icon: Icon }: MetricCardProps) {
	return (
		<div className="flex flex-col gap-3">
			<div className="flex items-center gap-2 text-sm dark:text-gray-500 text-gray-500">
				<Icon className="w-4 h-4" />
				<span>{label}</span>
			</div>
			<div className="flex items-baseline gap-1">
				<span className="text-2xl font-semibold dark:text-white text-gray-900">
					{value}
				</span>
			</div>
		</div>
	);
}
