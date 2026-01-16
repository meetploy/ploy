"use client";

import {
	Activity,
	AlertTriangle,
	Eye,
	HardDrive,
	RefreshCw,
	Users,
} from "lucide-react";
import { use, useState } from "react";

import {
	AnalyticsChart,
	AnalyticsMetricCard,
	AnalyticsTopPaths,
} from "@/components/analytics";
import { Button } from "@/lib/components/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/lib/components/select";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

type TimeRange = "1h" | "6h" | "24h" | "7d" | "30d";

function formatBytes(bytes: number): string {
	if (bytes === 0) {
		return "0 B";
	}
	const k = 1024;
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

function formatResponseTime(ms: number | null): string {
	if (ms === null) {
		return "N/A";
	}
	if (ms < 1000) {
		return `${ms.toFixed(0)}ms`;
	}
	return `${(ms / 1000).toFixed(2)}s`;
}

export default function OrgAnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string }>;
}) {
	const { orgId } = use(params);
	const [timeRange, setTimeRange] = useState<TimeRange>("24h");
	const api = useApi();
	const { selectedOrganization } = useDashboardContext();

	const {
		data: summaryData,
		isLoading: summaryLoading,
		refetch: refetchSummary,
	} = api.useQuery("get", "/orgs/{orgId}/analytics/summary", {
		params: {
			path: { orgId },
			query: { timeRange },
		},
	});

	const { data: requestsData, isLoading: requestsLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/analytics/timeseries",
		{
			params: {
				path: { orgId },
				query: { timeRange, metric: "requests" },
			},
		},
	);

	const { data: visitorsData, isLoading: visitorsLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/analytics/timeseries",
		{
			params: {
				path: { orgId },
				query: { timeRange, metric: "visitors" },
			},
		},
	);

	const { data: pageviewsData, isLoading: pageviewsLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/analytics/timeseries",
		{
			params: {
				path: { orgId },
				query: { timeRange, metric: "pageviews" },
			},
		},
	);

	const { data: errorsData, isLoading: errorsLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/analytics/timeseries",
		{
			params: {
				path: { orgId },
				query: { timeRange, metric: "errors" },
			},
		},
	);

	const { data: topPathsData, isLoading: topPathsLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/analytics/top-paths",
		{
			params: {
				path: { orgId },
				query: { timeRange, limit: 10 },
			},
		},
	);

	const summary = summaryData?.summary;

	const handleRefresh = () => {
		refetchSummary();
	};

	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between">
				<div>
					<h1 className="text-2xl font-bold">Organization Analytics</h1>
					<p className="text-muted-foreground text-sm">
						Monitor traffic and performance across all projects in{" "}
						{selectedOrganization?.name || "this organization"}
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" onClick={handleRefresh}>
						<RefreshCw className="mr-2 h-4 w-4" />
						Refresh
					</Button>
					<Select
						value={timeRange}
						onValueChange={(v) => setTimeRange(v as TimeRange)}
					>
						<SelectTrigger className="w-[140px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="1h">Last 1 hour</SelectItem>
							<SelectItem value="6h">Last 6 hours</SelectItem>
							<SelectItem value="24h">Last 24 hours</SelectItem>
							<SelectItem value="7d">Last 7 days</SelectItem>
							<SelectItem value="30d">Last 30 days</SelectItem>
						</SelectContent>
					</Select>
				</div>
			</div>

			{/* Metric Cards */}
			<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
				<AnalyticsMetricCard
					title="Total Requests"
					value={summary?.totalRequests?.toLocaleString() || "0"}
					icon={Activity}
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Unique Visitors"
					value={summary?.uniqueVisitors?.toLocaleString() || "0"}
					icon={Users}
					iconColor="text-blue-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Pageviews"
					value={summary?.pageviews?.toLocaleString() || "0"}
					icon={Eye}
					iconColor="text-green-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Errors"
					value={summary?.errors?.toLocaleString() || "0"}
					icon={AlertTriangle}
					iconColor="text-red-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Bandwidth"
					value={
						summary?.totalBandwidth
							? formatBytes(Number(summary.totalBandwidth))
							: "0 B"
					}
					icon={HardDrive}
					iconColor="text-purple-500"
					isLoading={summaryLoading}
				/>
			</div>

			{/* Charts */}
			<div className="grid gap-4 md:grid-cols-2">
				<AnalyticsChart
					title="Requests Over Time"
					data={requestsData?.data || []}
					isLoading={requestsLoading}
					color="hsl(var(--primary))"
				/>
				<AnalyticsChart
					title="Unique Visitors Over Time"
					data={visitorsData?.data || []}
					isLoading={visitorsLoading}
					color="hsl(210, 100%, 50%)"
				/>
				<AnalyticsChart
					title="Pageviews Over Time"
					data={pageviewsData?.data || []}
					isLoading={pageviewsLoading}
					color="hsl(142, 76%, 36%)"
				/>
				<AnalyticsChart
					title="Errors Over Time"
					data={errorsData?.data || []}
					isLoading={errorsLoading}
					color="hsl(0, 84%, 60%)"
				/>
			</div>

			{/* Top Paths */}
			<AnalyticsTopPaths
				paths={topPathsData?.paths || []}
				isLoading={topPathsLoading}
			/>

			{/* Summary Stats */}
			{summary?.avgResponseTime !== undefined &&
				summary?.avgResponseTime !== null && (
					<div className="text-muted-foreground text-sm">
						Average response time: {formatResponseTime(summary.avgResponseTime)}
					</div>
				)}
		</div>
	);
}
