"use client";

import { useMemo, useState } from "react";

import {
	AnalyticsProjectsTable,
	AnalyticsSeriesChart,
	type ChartSeries,
	type ProjectUsageRow,
	type SeriesDataPoint,
} from "@/components/analytics";
import { formatBytes, formatMilliseconds } from "@/lib/analytics-format";
import { useApi } from "@/lib/fetch-client";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

export type ProjectsBreakdownResponse =
	paths["/orgs/{orgId}/analytics/projects"]["get"]["responses"][200]["content"]["application/json"];

type ProjectBreakdown = ProjectsBreakdownResponse["projects"][number];
type BreakdownMetric = keyof ProjectBreakdown["series"];

const ALL_PROJECTS = "all";

// Charts stay readable with a handful of lines; the rest of the projects are
// folded into one "Other projects" line and remain listed in the table.
const MAX_CHART_SERIES = 8;

const SERIES_COLORS = [
	"var(--color-chart-1)",
	"var(--color-chart-2)",
	"var(--color-chart-3)",
	"var(--color-chart-4)",
	"var(--color-chart-5)",
	"#f97316",
	"#14b8a6",
	"#a855f7",
];
const OTHER_COLOR = "var(--color-muted-foreground)";

const CHARTS: {
	metric: BreakdownMetric;
	title: string;
	formatValue?: (value: number) => string;
}[] = [
	{ metric: "requests", title: "Requests by project" },
	{
		metric: "bandwidth",
		title: "Bandwidth by project",
		formatValue: formatBytes,
	},
	{
		metric: "cpuTime",
		title: "CPU time by project",
		formatValue: formatMilliseconds,
	},
	{
		metric: "responseTime",
		title: "Response time by project",
		formatValue: formatMilliseconds,
	},
	{ metric: "errors", title: "Errors by project" },
];

interface Props {
	orgId: string;
	timeRange: "6h" | "24h" | "7d" | "30d";
	initialData: ProjectsBreakdownResponse | null;
	isDefaultTimeRange: boolean;
}

export function ProjectBreakdown({
	orgId,
	timeRange,
	initialData,
	isDefaultTimeRange,
}: Props) {
	const api = useApi();
	const [selectedProject, setSelectedProject] = useState(ALL_PROJECTS);

	const { data, isLoading } = api.useQuery(
		"get",
		"/orgs/{orgId}/analytics/projects",
		{
			params: {
				path: { orgId },
				query: { timeRange },
			},
		},
		{
			initialData: isDefaultTimeRange ? (initialData ?? undefined) : undefined,
		},
	);

	const projects = data?.projects ?? [];
	const off = projects.filter((project) => project.requestLogs === "off");
	const buckets = data?.buckets ?? [];

	// Rank by requests so colors stay stable between charts and the table.
	const ranked = useMemo(
		() =>
			[...projects].sort(
				(a, b) => b.summary.totalRequests - a.summary.totalRequests,
			),
		[projects],
	);
	const colorOf = useMemo(() => {
		const colors = new Map<string, string>();
		ranked.forEach((project, index) => {
			colors.set(
				project.id,
				index < MAX_CHART_SERIES
					? SERIES_COLORS[index % SERIES_COLORS.length]
					: OTHER_COLOR,
			);
		});
		return colors;
	}, [ranked]);

	const visible =
		selectedProject === ALL_PROJECTS
			? ranked
			: ranked.filter((project) => project.id === selectedProject);
	const charted = visible.slice(0, MAX_CHART_SERIES);
	const folded = visible.slice(MAX_CHART_SERIES);

	const series: ChartSeries[] = [
		...charted.map((project) => ({
			key: project.id,
			label: project.name,
			color: colorOf.get(project.id) ?? OTHER_COLOR,
		})),
		...(folded.length > 0
			? [
					{
						key: "__other",
						label: `Other projects (${String(folded.length)})`,
						color: OTHER_COLOR,
					},
				]
			: []),
	];

	const chartData = (metric: BreakdownMetric): SeriesDataPoint[] =>
		buckets.map((timestamp, index) => {
			const point: SeriesDataPoint = { timestamp };
			for (const project of charted) {
				point[project.id] = project.series[metric][index] ?? 0;
			}
			if (folded.length > 0) {
				// Response time is a mean, not a sum, so average it across the rest.
				const values: number[] = folded.map(
					(project) => project.series[metric][index] ?? 0,
				);
				const total = values.reduce<number>((sum, value) => sum + value, 0);
				point.__other =
					metric === "responseTime" ? total / values.length : total;
			}
			return point;
		});

	const rows: ProjectUsageRow[] = visible.map((project) => ({
		id: project.id,
		name: project.name,
		color: colorOf.get(project.id),
		requests: project.summary.totalRequests,
		errors: project.summary.errors,
		requestBytes: Number(project.summary.totalRequestBytes),
		responseBytes: Number(project.summary.totalResponseBytes),
		cpuTime: project.summary.totalCpuTime,
		wallTime: project.summary.totalWallTime,
		avgResponseTime: project.summary.avgResponseTime,
	}));

	return (
		<section className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<h2 className="text-lg font-semibold">By project</h2>
					<p className="text-muted-foreground text-sm">
						Compare traffic, bandwidth and compute across the projects in this
						organization
					</p>
					{off.length > 0 && (
						<p className="text-muted-foreground text-sm">
							Request logs are off for{" "}
							{off.map((project) => project.name).join(", ")}. Their newer
							requests are only counted, without paths and response times.
						</p>
					)}
				</div>
				<Select value={selectedProject} onValueChange={setSelectedProject}>
					<SelectTrigger className="w-[220px]">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={ALL_PROJECTS}>All projects</SelectItem>
						{ranked.map((project) => (
							<SelectItem key={project.id} value={project.id}>
								{project.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			<div className="grid gap-4 md:grid-cols-2">
				{CHARTS.map((chart) => (
					<AnalyticsSeriesChart
						key={chart.metric}
						title={chart.title}
						series={series}
						data={chartData(chart.metric)}
						isLoading={isLoading}
						formatValue={chart.formatValue}
						emptyMessage="No projects in this organization"
					/>
				))}
			</div>

			<AnalyticsProjectsTable
				rows={rows}
				isLoading={isLoading}
				defaultSort="bandwidth"
				formatDuration={formatMilliseconds}
				onSelectProject={(projectId) => {
					setSelectedProject(
						projectId === selectedProject ? ALL_PROJECTS : projectId,
					);
				}}
			/>
		</section>
	);
}
