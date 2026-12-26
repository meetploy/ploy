import type { ChartSeries, SeriesDataPoint } from "@/components/analytics";
import type { paths } from "@/lib/api/v1";

export type ProjectsBreakdownResponse =
	paths["/orgs/{orgId}/analytics/projects"]["get"]["responses"][200]["content"]["application/json"];

type ProjectBreakdown = ProjectsBreakdownResponse["projects"][number];
export type BreakdownMetric = keyof ProjectBreakdown["series"];

// Charts stay readable with a handful of lines; the rest of the projects are
// folded into one "Other projects" line and remain listed in the table.
export const MAX_CHART_SERIES = 8;
export const OTHER_COLOR = "var(--color-muted-foreground)";

/** One line per project. Projects without this metric have no line. */
export function breakdownChart({
	metric,
	projects,
	buckets,
	colorOf,
}: {
	metric: BreakdownMetric;
	/** Ranked: the first ones get a line of their own. */
	projects: ProjectBreakdown[];
	buckets: string[];
	colorOf: Map<string, string>;
}): { series: ChartSeries[]; data: SeriesDataPoint[] } {
	const measured = (project: ProjectBreakdown) =>
		metric !== "responseTime" || project.requestLogs === "full";
	const charted = projects.slice(0, MAX_CHART_SERIES).filter(measured);
	const folded = projects.slice(MAX_CHART_SERIES).filter(measured);

	const series = charted.map((project) => ({
		key: project.id,
		label: project.name,
		color: colorOf.get(project.id) ?? OTHER_COLOR,
	}));
	if (folded.length > 0) {
		series.push({
			key: "__other",
			label: `Other projects (${String(folded.length)})`,
			color: OTHER_COLOR,
		});
	}

	const data = buckets.map((timestamp, index) => {
		const point: SeriesDataPoint = { timestamp };
		for (const project of charted) {
			point[project.id] = project.series[metric][index] ?? 0;
		}
		if (folded.length > 0) {
			// Response time is a mean, not a sum, so average it across the rest.
			const total = folded.reduce<number>(
				(sum, project) => sum + (project.series[metric][index] ?? 0),
				0,
			);
			point.__other = metric === "responseTime" ? total / folded.length : total;
		}
		return point;
	});
	return { series, data };
}
