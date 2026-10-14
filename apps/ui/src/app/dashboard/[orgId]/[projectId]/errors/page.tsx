"use client";

import { Activity, AlertTriangle, Cpu, Percent, RefreshCw } from "lucide-react";
import { use, useState } from "react";

import { AnalyticsMetricCard } from "@/components/analytics";
import {
	AnalyticsTimeRangeSelect,
	type AnalyticsTimeRange,
} from "@/components/analytics/time-range-select";
import { FailureCauseBreakdown } from "@/components/errors/failure-cause-breakdown";
import { FailuresChart } from "@/components/errors/failures-chart";
import { RecentFailuresTable } from "@/components/errors/recent-failures-table";
import { useApi } from "@/lib/fetch-client";

import { Button } from "@meetploy/storybook";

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

	const errors = api.useQuery("get", "/projects/{id}/errors", {
		params: { path: { id: projectId }, query: { timeRange } },
	});
	const recent = api.useQuery("get", "/projects/{id}/errors/recent", {
		params: { path: { id: projectId }, query: { timeRange, limit: 25 } },
	});

	const summary = errors.data?.summary;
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
			<div className="flex items-center justify-between">
				<div>
					<h1 className="text-2xl font-bold">Errors</h1>
					<p className="text-muted-foreground text-sm">
						Failed requests and why they failed
					</p>
				</div>
				<div className="flex items-center gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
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
					title="CPU Limit Exceeded"
					value={summary?.causes.cpuLimit.toLocaleString() ?? "0"}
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
				logsPath={`/dashboard/${orgId}/${projectId}/logs`}
			/>
		</div>
	);
}
