"use client";

import {
	Activity,
	AlertTriangle,
	Bug,
	Cpu,
	Layers,
	MessageSquareWarning,
	Percent,
	RefreshCw,
} from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { use, useState } from "react";

import { AnalyticsMetricCard } from "@/components/analytics";
import {
	AnalyticsTimeRangeSelect,
	type AnalyticsTimeRange,
} from "@/components/analytics/time-range-select";
import { ErrorAlertsPanel } from "@/components/errors/error-alerts-panel";
import { ErrorIssuesList } from "@/components/errors/error-issues-list";
import { FailureCauseBreakdown } from "@/components/errors/failure-cause-breakdown";
import { FailuresChart } from "@/components/errors/failures-chart";
import { RecentFailuresTable } from "@/components/errors/recent-failures-table";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import {
	OFF_FOR_PROJECT,
	RequestLogsOffNotice,
} from "@/components/request-logs/request-logs-off-notice";
import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@meetploy/storybook";

type ErrorsTab = "requests" | "issues" | "alerts";

const TABS: ErrorsTab[] = ["requests", "issues", "alerts"];

const DESCRIPTIONS: Record<ErrorsTab, string> = {
	requests: "Failed requests and why they failed",
	issues: "Errors your code threw or logged, grouped by where they came from",
	alerts: "Email alerts when your project hits a new error or failure",
};

const PLAN_LABELS: Record<string, string> = {
	free: "Free",
	pro: "Pro",
	enterprise: "Enterprise",
};

function formatCpuLimit(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

function formatRate(rate: number | null | undefined): string {
	if (rate === null || rate === undefined) {
		return "—";
	}
	const percent = rate * 100;
	return `${percent > 0 && percent < 0.01 ? "<0.01" : percent.toFixed(2)}%`;
}

export default function ErrorsPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = use(params);
	const [timeRange, setTimeRange] = useState<AnalyticsTimeRange>("24h");
	const api = useApi();
	const searchParams = useSearchParams();
	const router = useRouter();
	const pathname = usePathname();
	const requestedTab = searchParams.get("tab");
	const tab: ErrorsTab =
		TABS.find((candidate) => candidate === requestedTab) ?? "requests";
	const setTab = (next: ErrorsTab) => {
		const query = new URLSearchParams(searchParams.toString());
		if (next !== "requests") {
			query.set("tab", next);
		} else {
			query.delete("tab");
		}
		const search = query.toString();
		router.replace(search ? `${pathname}?${search}` : pathname, {
			scroll: false,
		});
	};
	const logsPath = `/dashboard/${orgId}/${projectId}/logs`;

	const errors = api.useQuery(
		"get",
		"/projects/{id}/errors",
		{ params: { path: { id: projectId }, query: { timeRange } } },
		{ enabled: tab === "requests" },
	);
	const recent = api.useQuery(
		"get",
		"/projects/{id}/errors/recent",
		{ params: { path: { id: projectId }, query: { timeRange, limit: 25 } } },
		{ enabled: tab === "requests" },
	);
	const issues = api.useQuery(
		"get",
		"/projects/{id}/errors/issues",
		{ params: { path: { id: projectId }, query: { timeRange } } },
		{ enabled: tab === "issues" },
	);

	const issueList = issues.data?.issues ?? [];
	const issueEvents = issueList.reduce((sum, issue) => sum + issue.count, 0);
	const unhandledEvents = issueList
		.filter((issue) => issue.mechanism === "uncaught")
		.reduce((sum, issue) => sum + issue.count, 0);
	const pathsOff = issues.data?.requestLogs === "off";
	const affectedPaths = issues.data?.pathCount ?? 0;

	const summary = errors.data?.summary;
	const off = errors.data?.requestLogs === "off";
	const cpuLimitMs = errors.data?.cpuLimitMs;
	const plan = errors.data ? PLAN_LABELS[errors.data.plan] : undefined;
	const cpuLimitNote =
		cpuLimitMs === null
			? `No CPU limit on the ${plan} plan`
			: cpuLimitMs !== undefined
				? `Limit: ${formatCpuLimit(cpuLimitMs)} CPU per request on the ${plan} plan`
				: "";

	return (
		<div className="space-y-6">
			<div className="flex flex-wrap items-center justify-between gap-4">
				<div>
					<h1 className="text-2xl font-bold">Errors</h1>
					<p className="text-muted-foreground text-sm">{DESCRIPTIONS[tab]}</p>
				</div>
				<div
					className={tab === "alerts" ? "hidden" : "flex items-center gap-2"}
				>
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							if (tab === "issues") {
								void issues.refetch();
								return;
							}
							void errors.refetch();
							void recent.refetch();
						}}
					>
						<RefreshCw className="mr-2 h-4 w-4" />
						Refresh
					</Button>
					<AnalyticsTimeRangeSelect value={timeRange} onChange={setTimeRange} />
				</div>
			</div>

			<Tabs
				value={tab}
				onValueChange={(value) => setTab(value as ErrorsTab)}
				className="gap-6"
			>
				<TabsList>
					<TabsTrigger value="requests">Failed requests</TabsTrigger>
					<TabsTrigger value="issues">Issues</TabsTrigger>
					<TabsTrigger value="alerts">Alerts</TabsTrigger>
				</TabsList>

				<TabsContent value="alerts" className="space-y-6">
					<RequestLogsOffNote place="alerts" />
					{tab === "alerts" && <ErrorAlertsPanel projectId={projectId} />}
				</TabsContent>

				<TabsContent value="issues" className="space-y-6">
					<RequestLogsOffNotice>
						Errors have the full hour instead of their exact time, and no path.
					</RequestLogsOffNotice>
					<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
						<AnalyticsMetricCard
							title="Issues"
							value={issueList.length.toLocaleString()}
							description="Distinct errors in this period"
							icon={Layers}
							isLoading={issues.isLoading}
						/>
						<AnalyticsMetricCard
							title="Error Events"
							value={issueEvents.toLocaleString()}
							icon={AlertTriangle}
							iconColor="text-red-500"
							isLoading={issues.isLoading}
						/>
						<AnalyticsMetricCard
							title="Unhandled"
							value={unhandledEvents.toLocaleString()}
							description="Uncaught exceptions and rejections"
							icon={Bug}
							iconColor="text-red-500"
							isLoading={issues.isLoading}
						/>
						<AnalyticsMetricCard
							title="Affected Paths"
							value={pathsOff ? "Off" : affectedPaths.toLocaleString()}
							description={pathsOff ? OFF_FOR_PROJECT : undefined}
							icon={MessageSquareWarning}
							iconColor="text-amber-500"
							isLoading={issues.isLoading}
						/>
					</div>
					<ErrorIssuesList
						issues={issueList}
						isLoading={issues.isLoading}
						truncated={issues.data?.truncated ?? false}
						logsPath={logsPath}
					/>
				</TabsContent>

				<TabsContent value="requests" className="space-y-6">
					<RequestLogsOffNotice>
						Failed requests are only counted, per full hour. A timeout counts
						under another cause, and a client that disconnects is not a failure.
					</RequestLogsOffNotice>
					<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
						<AnalyticsMetricCard
							title="Total Requests"
							value={summary?.totalRequests.toLocaleString() ?? "0"}
							icon={Activity}
							isLoading={errors.isLoading}
						/>
						<AnalyticsMetricCard
							title="Failed Requests"
							value={summary?.failedRequests.toLocaleString() ?? "0"}
							icon={AlertTriangle}
							iconColor="text-red-500"
							isLoading={errors.isLoading}
						/>
						<AnalyticsMetricCard
							title="Failure Rate"
							value={formatRate(summary?.failureRate)}
							description="Of all requests in this period"
							icon={Percent}
							iconColor="text-red-500"
							isLoading={errors.isLoading}
						/>
						<AnalyticsMetricCard
							title={off ? "CPU or Memory Limit" : "CPU Limit Exceeded"}
							value={(
								(off ? summary?.causes.limit : summary?.causes.cpuLimit) ?? 0
							).toLocaleString()}
							description={cpuLimitNote}
							icon={Cpu}
							iconColor="text-orange-500"
							isLoading={errors.isLoading}
						/>
					</div>

					<div className="grid gap-4 lg:grid-cols-3">
						<div className="lg:col-span-2">
							<FailuresChart
								data={errors.data?.timeseries ?? []}
								causes={summary?.causes}
								isLoading={errors.isLoading}
							/>
						</div>
						<FailureCauseBreakdown
							causes={summary?.causes}
							isLoading={errors.isLoading}
							cpuLimitNote={cpuLimitNote}
						/>
					</div>

					<RecentFailuresTable
						failures={recent.data?.failures ?? []}
						isLoading={recent.isLoading}
						off={recent.data?.requestLogs === "off"}
						logsPath={logsPath}
					/>
				</TabsContent>
			</Tabs>
		</div>
	);
}
