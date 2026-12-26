import { OrganizationAnalyticsNavigation } from "@/components/analytics/organization-analytics-navigation";
import { OrganizationProductAnalytics } from "@/components/analytics/organization-product-analytics";
import { fetchServerData } from "@/lib/server-api";

import {
	OrgAnalyticsClient,
	type SummaryResponse,
	type TimeseriesResponse,
	type TopPathsResponse,
} from "./analytics-client";

import type { ProjectsBreakdownResponse } from "@/lib/project-breakdown";

interface Props {
	params: Promise<{ orgId: string }>;
	searchParams: Promise<{ view?: string }>;
}

const DEFAULT_TIME_RANGE = "24h";

export default async function OrgAnalyticsPage({
	params,
	searchParams,
}: Props) {
	const { orgId } = await params;
	if ((await searchParams).view === "product") {
		return (
			<div className="space-y-6">
				<OrganizationAnalyticsNavigation orgId={orgId} product />
				<OrganizationProductAnalytics orgId={orgId} />
			</div>
		);
	}

	// Prefetch the default time range server-side so charts and metrics render
	// with real data instead of flashing loading states. Keep the query params in
	// sync with the client's initial state in analytics-client.
	const [
		initialSummary,
		initialRequests,
		initialErrors,
		initialTopPaths,
		initialProjects,
	] = await Promise.all([
		fetchServerData<SummaryResponse>("GET", "/orgs/{orgId}/analytics/summary", {
			params: {
				path: { orgId },
				query: { timeRange: DEFAULT_TIME_RANGE },
			},
		}),
		fetchServerData<TimeseriesResponse>(
			"GET",
			"/orgs/{orgId}/analytics/timeseries",
			{
				params: {
					path: { orgId },
					query: { timeRange: DEFAULT_TIME_RANGE, metric: "requests" },
				},
			},
		),
		fetchServerData<TimeseriesResponse>(
			"GET",
			"/orgs/{orgId}/analytics/timeseries",
			{
				params: {
					path: { orgId },
					query: { timeRange: DEFAULT_TIME_RANGE, metric: "errors" },
				},
			},
		),
		fetchServerData<TopPathsResponse>(
			"GET",
			"/orgs/{orgId}/analytics/top-paths",
			{
				params: {
					path: { orgId },
					query: { timeRange: DEFAULT_TIME_RANGE, limit: 10 },
				},
			},
		),
		fetchServerData<ProjectsBreakdownResponse>(
			"GET",
			"/orgs/{orgId}/analytics/projects",
			{
				params: {
					path: { orgId },
					query: { timeRange: DEFAULT_TIME_RANGE },
				},
			},
		),
	]);

	return (
		<div className="space-y-6">
			<OrganizationAnalyticsNavigation orgId={orgId} />
			<OrgAnalyticsClient
				orgId={orgId}
				initialSummary={initialSummary}
				initialRequests={initialRequests}
				initialErrors={initialErrors}
				initialTopPaths={initialTopPaths}
				initialProjects={initialProjects}
			/>
		</div>
	);
}
