import { fetchServerData } from "@/lib/server-api";

import {
	OrgAnalyticsClient,
	type SummaryResponse,
	type TimeseriesResponse,
	type TopPathsResponse,
} from "./analytics-client";

interface Props {
	params: Promise<{ orgId: string }>;
}

const DEFAULT_TIME_RANGE = "24h";

export default async function OrgAnalyticsPage({ params }: Props) {
	const { orgId } = await params;

	// Prefetch the default time range server-side so charts and metrics render
	// with real data instead of flashing loading states. Keep the query params in
	// sync with the client's initial state in analytics-client.
	const [
		initialSummary,
		initialRequests,
		initialVisitors,
		initialPageviews,
		initialErrors,
		initialTopPaths,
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
					query: { timeRange: DEFAULT_TIME_RANGE, metric: "visitors" },
				},
			},
		),
		fetchServerData<TimeseriesResponse>(
			"GET",
			"/orgs/{orgId}/analytics/timeseries",
			{
				params: {
					path: { orgId },
					query: { timeRange: DEFAULT_TIME_RANGE, metric: "pageviews" },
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
	]);

	return (
		<OrgAnalyticsClient
			orgId={orgId}
			initialSummary={initialSummary}
			initialRequests={initialRequests}
			initialVisitors={initialVisitors}
			initialPageviews={initialPageviews}
			initialErrors={initialErrors}
			initialTopPaths={initialTopPaths}
		/>
	);
}
