"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	AlertTriangle,
	Cpu,
	Eye,
	HardDrive,
	MousePointerClick,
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
import {
	AnalyticsTimeRangeSelect,
	type AnalyticsTimeRange,
} from "@/components/analytics/time-range-select";
import { VisitorsChart } from "@/components/analytics/visitors-chart";
import { formatBytes, formatMilliseconds } from "@/lib/analytics-format";
import { useApi } from "@/lib/fetch-client";

import { Button } from "@meetploy/storybook";

export default function AnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { projectId } = use(params);
	const [timeRange, setTimeRange] = useState<AnalyticsTimeRange>("24h");
	const api = useApi();
	const queryClient = useQueryClient();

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
		void refetchSummary();
		void queryClient.invalidateQueries({
			predicate: (query) =>
				query.queryKey.some(
					(part) =>
						typeof part === "string" &&
						part.startsWith("/projects/") &&
						part.includes("/analytics/"),
				),
		});
	};

	return (
		<div className="space-y-6">
			<div className="flex flex-wrap items-center justify-between gap-4">
				<div>
					<h1 className="text-2xl font-bold">Request analytics</h1>
					<p className="text-muted-foreground text-sm">
						Monitor your project&apos;s traffic and performance
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Button variant="outline" size="sm" onClick={handleRefresh}>
						<RefreshCw className="mr-2 h-4 w-4" />
						Refresh
					</Button>
					<AnalyticsTimeRangeSelect value={timeRange} onChange={setTimeRange} />
				</div>
			</div>

			{/* Metric Cards */}
			<div className="grid gap-4 md:grid-cols-3 xl:grid-cols-6">
				<AnalyticsMetricCard
					title="Total Requests"
					description="All traffic, incl. assets, APIs and bots"
					value={summary?.totalRequests?.toLocaleString() ?? "0"}
					icon={Activity}
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Visitors"
					description="Unique per day, without cookies"
					value={summary?.uniqueVisitors?.toLocaleString() ?? "0"}
					icon={Users}
					iconColor="text-blue-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Sessions"
					description={
						summary?.bounceRate === null || summary?.bounceRate === undefined
							? "Visits; 30 min inactivity ends one"
							: `${Math.round(summary.bounceRate * 100)}% bounce rate`
					}
					value={summary?.sessions?.toLocaleString() ?? "0"}
					icon={MousePointerClick}
					iconColor="text-indigo-500"
					isLoading={summaryLoading}
				/>
				<AnalyticsMetricCard
					title="Pageviews"
					description="Page navigations by real browsers"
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
					description={`${formatBytes(Number(summary?.totalRequestBytes ?? 0))} in · ${formatBytes(Number(summary?.totalResponseBytes ?? 0))} out`}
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
				<VisitorsChart
					data={visitorsData?.data ?? []}
					isLoading={visitorsLoading}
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
