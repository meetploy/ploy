"use client";

import {
	Activity,
	AlertTriangle,
	Cpu,
	Eye,
	HardDrive,
	RefreshCw,
	Timer,
	Users,
} from "lucide-react";
import { use, useState } from "react";

import {
	AnalyticsChart,
	AnalyticsMetricCard,
	AnalyticsTopPaths,
} from "@/components/analytics";
import { formatBytes, formatMilliseconds } from "@/lib/analytics-format";
import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

type TimeRange = "6h" | "24h" | "7d" | "30d";

export default function AnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = use(params);
	const [timeRange, setTimeRange] = useState<TimeRange>("24h");
	const api = useApi();

	const {
		data: summaryData,
		isLoading: summaryLoading,
		refetch: refetchSummary,
	} = api.useQuery("get", "/projects/{id}/analytics/summary", {
		params: {
			path: { id: projectId },
			query: { timeRange },
		},
	});

	const { data: requestsData, isLoading: requestsLoading } = api.useQuery(
		"get",
		"/projects/{id}/analytics/timeseries",
		{
			params: {
				path: { id: projectId },
				query: { timeRange, metric: "requests" },
			},
		},
	);

	const { data: visitorsData, isLoading: visitorsLoading } = api.useQuery(
		"get",
		"/projects/{id}/analytics/timeseries",
		{
			params: {
				path: { id: projectId },
				query: { timeRange, metric: "visitors" },
			},
		},
	);

	const { data: pageviewsData, isLoading: pageviewsLoading } = api.useQuery(
		"get",
		"/projects/{id}/analytics/timeseries",
		{
			params: {
				path: { id: projectId },
				query: { timeRange, metric: "pageviews" },
			},
		},
	);

	const { data: errorsData, isLoading: errorsLoading } = api.useQuery(
		"get",
		"/projects/{id}/analytics/timeseries",
		{
			params: {
				path: { id: projectId },
				query: { timeRange, metric: "errors" },
			},
		},
	);

	const { data: responseTimeData, isLoading: responseTimeLoading } =
		api.useQuery("get", "/projects/{id}/analytics/timeseries", {
			params: {
				path: { id: projectId },
				query: { timeRange, metric: "responseTime" },
			},
		});

	const { data: cpuTimeData, isLoading: cpuTimeLoading } = api.useQuery(
		"get",
		"/projects/{id}/analytics/timeseries",
		{
			params: {
				path: { id: projectId },
				query: { timeRange, metric: "cpuTime" },
			},
		},
	);

	const { data: topPathsData, isLoading: topPathsLoading } = api.useQuery(
		"get",
		"/projects/{id}/analytics/top-paths",
		{
			params: {
				path: { id: projectId },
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
					<h1 className="text-2xl font-bold">Analytics</h1>
					<p className="text-muted-foreground text-sm">
						Monitor your project&apos;s traffic and performance
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" onClick={handleRefresh}>
						<RefreshCw className="mr-2 h-4 w-4" />
						Refresh
					</Button>
					<Select
						value={timeRange}
						onValueChange={(v) => {
							setTimeRange(v as TimeRange);
						}}
					>
						<SelectTrigger className="w-[140px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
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
					value={summary?.totalRequests?.toLocaleString() ?? "0"}
					icon={Activity}
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Unique Visitors"
					value={summary?.uniqueVisitors?.toLocaleString() ?? "0"}
					icon={Users}
					iconColor="text-blue-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Pageviews"
					value={summary?.pageviews?.toLocaleString() ?? "0"}
					icon={Eye}
					iconColor="text-green-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Errors"
					value={summary?.errors?.toLocaleString() ?? "0"}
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

			{/* Performance and compute */}
			<div className="grid gap-4 md:grid-cols-3">
				<AnalyticsMetricCard
					title="Avg Response Time"
					value={formatMilliseconds(summary?.avgResponseTime)}
					description="Wall time per request"
					icon={Timer}
					iconColor="text-amber-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Avg CPU Time"
					value={formatMilliseconds(summary?.avgCpuTime)}
					description="CPU time per request"
					icon={Cpu}
					iconColor="text-cyan-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Total CPU Time"
					value={formatMilliseconds(summary?.totalCpuTime ?? 0)}
					description="Across all requests in this period"
					icon={Cpu}
					iconColor="text-cyan-500"
					isLoading={summaryLoading}
				/>
			</div>

			{/* Charts */}
			<div className="grid gap-4 md:grid-cols-2">
				<AnalyticsChart
					title="Requests Over Time"
					data={requestsData?.data ?? []}
					isLoading={requestsLoading}
					color="var(--color-chart-1)"
				/>
				<AnalyticsChart
					title="Unique Visitors Over Time"
					data={visitorsData?.data ?? []}
					isLoading={visitorsLoading}
					color="var(--color-chart-2)"
				/>
				<AnalyticsChart
					title="Pageviews Over Time"
					data={pageviewsData?.data ?? []}
					isLoading={pageviewsLoading}
					color="var(--color-chart-3)"
				/>
				<AnalyticsChart
					title="Errors Over Time"
					data={errorsData?.data ?? []}
					isLoading={errorsLoading}
					color="var(--color-chart-5)"
				/>
				<AnalyticsChart
					title="Response Time Over Time"
					data={responseTimeData?.data ?? []}
					isLoading={responseTimeLoading}
					color="var(--color-chart-4)"
					formatValue={formatMilliseconds}
				/>
				<AnalyticsChart
					title="CPU Time Over Time"
					data={cpuTimeData?.data ?? []}
					isLoading={cpuTimeLoading}
					color="var(--color-chart-2)"
					formatValue={formatMilliseconds}
				/>
			</div>

			{/* Top Paths */}
			<AnalyticsTopPaths
				paths={topPathsData?.paths ?? []}
				isLoading={topPathsLoading}
			/>
		</div>
	);
}
