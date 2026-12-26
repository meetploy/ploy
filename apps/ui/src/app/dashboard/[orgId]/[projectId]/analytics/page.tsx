"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	AlertTriangle,
	Cpu,
	HardDrive,
	RefreshCw,
	Timer,
} from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { use, useState } from "react";

import {
	AnalyticsChart,
	AnalyticsMetricCard,
	AnalyticsTopPaths,
} from "@/components/analytics";
import { ProductAnalyticsDashboard } from "@/components/analytics/product-analytics-dashboard";
import {
	AnalyticsTimeRangeSelect,
	type AnalyticsTimeRange,
} from "@/components/analytics/time-range-select";
import { WebAnalyticsPanel } from "@/components/analytics/web-analytics";
import {
	OFF_FOR_PROJECT,
	RequestLogsOffNotice,
} from "@/components/request-logs/request-logs-off-notice";
import { formatBytes, formatMilliseconds } from "@/lib/analytics-format";
import {
	parseProjectAnalyticsView,
	projectAnalyticsHref,
} from "@/lib/analytics-navigation";
import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@meetploy/storybook";

export default function AnalyticsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = use(params);
	const [timeRange, setTimeRange] = useState<AnalyticsTimeRange>("24h");
	const api = useApi();
	const queryClient = useQueryClient();
	const router = useRouter();
	const [end, setEnd] = useState(() => new Date().toISOString());
	const view = parseProjectAnalyticsView(useSearchParams().get("view"));
	const setView = (next: string) => {
		router.replace(
			projectAnalyticsHref(orgId, projectId, parseProjectAnalyticsView(next)),
			{ scroll: false },
		);
	};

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
	const off = summaryData?.requestLogs === "off";

	const handleRefresh = () => {
		setEnd(new Date().toISOString());
		void refetchSummary();
		void queryClient.invalidateQueries({
			predicate: (query) =>
				query.queryKey.some(
					(part) =>
						typeof part === "string" &&
						part.startsWith("/projects/") &&
						(part.includes("/analytics/") || part.includes("/web-analytics/")),
				),
		});
	};

	return (
		<div className="space-y-6">
			<div className="flex flex-wrap items-center justify-between gap-4">
				<div>
					<h1 className="text-2xl font-bold">Analytics</h1>
					<p className="text-muted-foreground text-sm">
						Traffic measures requests. Web analytics measures visits. Product
						analytics measures actions.
					</p>
				</div>
				{view !== "product" && (
					<div className="flex items-center gap-2">
						<Button variant="outline" size="sm" onClick={handleRefresh}>
							<RefreshCw className="mr-2 h-4 w-4" />
							Refresh
						</Button>
						<AnalyticsTimeRangeSelect
							value={timeRange}
							onChange={(next) => {
								setTimeRange(next);
								setEnd(new Date().toISOString());
							}}
						/>
					</div>
				)}
			</div>

			<Tabs value={view} onValueChange={setView}>
				<TabsList className="max-w-full overflow-x-auto">
					<TabsTrigger value="traffic">Traffic</TabsTrigger>
					<TabsTrigger value="web">
						Web<span className="hidden sm:inline">&nbsp;analytics</span>
					</TabsTrigger>
					<TabsTrigger value="product">
						Product<span className="hidden sm:inline">&nbsp;analytics</span>
					</TabsTrigger>
				</TabsList>
				<TabsContent value="product" className="mt-6">
					<ProductAnalyticsDashboard orgId={orgId} projectId={projectId} />
				</TabsContent>
				<TabsContent value="web" className="mt-6">
					<WebAnalyticsPanel
						projectId={projectId}
						timeRange={timeRange}
						end={end}
					/>
				</TabsContent>
				<TabsContent value="traffic" className="mt-6 space-y-6">
					<p className="text-muted-foreground text-sm">
						All requests served by your deployments, including assets, APIs and
						bots.
					</p>
					<RequestLogsOffNotice>
						Requests are only counted, per full hour.
					</RequestLogsOffNotice>

					{/* Metric Cards */}
					<div className="grid gap-4 md:grid-cols-3">
						<AnalyticsMetricCard
							title="Total Requests"
							value={summary?.totalRequests?.toLocaleString() ?? "0"}
							icon={Activity}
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
							value={off ? "Off" : formatMilliseconds(summary?.avgResponseTime)}
							description={off ? OFF_FOR_PROJECT : "Wall time per request"}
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
							title="Errors Over Time"
							data={errorsData?.data ?? []}
							isLoading={errorsLoading}
							color="var(--color-chart-5)"
						/>
						<AnalyticsChart
							title="Response Time Over Time"
							data={responseTimeData?.data ?? []}
							isLoading={responseTimeLoading}
							unavailable={
								responseTimeData?.requestLogs === "off"
									? OFF_FOR_PROJECT
									: undefined
							}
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
						emptyMessage={
							topPathsData?.requestLogs === "off" ? OFF_FOR_PROJECT : undefined
						}
					/>
				</TabsContent>
			</Tabs>
		</div>
	);
}
