"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Clock,
	Eye,
	Globe,
	LogOut,
	MousePointerClick,
	ShieldCheck,
	Users,
} from "lucide-react";
import { useState } from "react";

import {
	AnalyticsMetricCard,
	AnalyticsSeriesChart,
	AnalyticsTopPaths,
} from "@/components/analytics";
import { AnalyticsVisits } from "@/components/analytics/analytics-people";
import { DestructiveConfirmation } from "@/components/analytics/product-analytics-settings";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { formatMilliseconds } from "@/lib/analytics-format";
import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Label,
	Switch,
} from "@meetploy/storybook";

import type { AnalyticsTimeRange } from "@/components/analytics/time-range-select";
import type { paths } from "@/lib/api/v1";
import type { AnalyticsWindow } from "@/lib/product-analytics";

type WebAnalyticsConfig =
	paths["/projects/{id}/web-analytics/config"]["get"]["responses"][200]["content"]["application/json"];
type WebAnalyticsDimension =
	paths["/projects/{id}/web-analytics/breakdown"]["get"]["parameters"]["query"]["dimension"];

const BREAKDOWNS: {
	dimension: WebAnalyticsDimension;
	title: string;
	keyLabel: string;
	countLabel: string;
	empty: string;
}[] = [
	{
		dimension: "path",
		title: "Top pages",
		keyLabel: "Page",
		countLabel: "Pageviews",
		empty: "(unknown)",
	},
	{
		dimension: "entry",
		title: "Entry pages",
		keyLabel: "Page",
		countLabel: "Sessions",
		empty: "(unknown)",
	},
	{
		dimension: "referrer",
		title: "Referrers",
		keyLabel: "Referrer",
		countLabel: "Sessions",
		empty: "Direct / none",
	},
	{
		dimension: "device",
		title: "Devices",
		keyLabel: "Device",
		countLabel: "Pageviews",
		empty: "(unknown)",
	},
	{
		dimension: "browser",
		title: "Browsers",
		keyLabel: "Browser",
		countLabel: "Pageviews",
		empty: "(unknown)",
	},
];

function formatPercent(value: number | null | undefined): string {
	return value === null || value === undefined
		? "—"
		: `${(value * 100).toFixed(1)}%`;
}

function useWebAnalyticsKeys(projectId: string) {
	const queryClient = useQueryClient();
	return () =>
		queryClient.invalidateQueries({
			predicate: (query) =>
				query.queryKey.some(
					(part) =>
						typeof part === "string" &&
						part.startsWith("/projects/{id}/web-analytics/"),
				) && JSON.stringify(query.queryKey).includes(JSON.stringify(projectId)),
		});
}

export function WebAnalyticsPanel({
	projectId,
	timeRange,
	end,
}: {
	projectId: string;
	timeRange: AnalyticsTimeRange;
	end: string;
}) {
	const api = useApi();
	const hours = { "6h": 6, "24h": 24, "7d": 168, "30d": 720 }[timeRange];
	const window: AnalyticsWindow = {
		start: new Date(new Date(end).getTime() - hours * 3600000).toISOString(),
		end,
	};
	const { selectedOrganization, selectedProject } = useDashboardContext();
	const off = selectedProject?.requestLogs === "off";
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const config = api.useQuery("get", "/projects/{id}/web-analytics/config", {
		params: { path: { id: projectId } },
	});

	if (config.isPending) {
		return (
			<p className="text-muted-foreground py-10 text-sm">
				Loading web analytics…
			</p>
		);
	}
	if (config.error || !config.data) {
		return (
			<p role="alert" className="text-destructive text-sm">
				Web analytics settings could not be loaded.
			</p>
		);
	}
	if (off && !config.data.enabled) {
		return (
			<div className="space-y-4">
				<RequestLogsOffNote place="webAnalytics" />
				{canManage && config.data.siteToken && (
					<DeleteWebAnalyticsData projectId={projectId} />
				)}
			</div>
		);
	}
	if (!config.data.enabled) {
		return (
			<WebAnalyticsDisabled
				projectId={projectId}
				config={config.data}
				canManage={canManage}
			/>
		);
	}
	return (
		<div className="space-y-6">
			<WebAnalyticsReport projectId={projectId} timeRange={timeRange} />
			<AnalyticsVisits
				key={window.start}
				projectId={projectId}
				window={window}
			/>
			<WebAnalyticsSettings
				projectId={projectId}
				config={config.data}
				canManage={canManage}
			/>
		</div>
	);
}

function PrivacyNotes() {
	return (
		<ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
			<li>
				No cookies, browser storage or persistent identifiers. Web analytics
				stores no raw IP addresses or user agents; Traffic request logs are
				separate and keep their own data.
			</li>
			<li>
				Visitors are estimated from a site-specific hash whose key rotates every
				UTC day, so returning visitors are counted again each day. An active
				session can continue across midnight; sessions end after 30 idle
				minutes.
			</li>
			<li>
				Query strings and fragments are dropped; path segments that look like
				IDs, emails or tokens are masked. Visitors with Global Privacy Control
				or Do Not Track enabled are not counted.
			</li>
			<li>
				Optional correlation can link the current pageview to consented product
				identity and explicitly instrumented requests; this is off by default.
			</li>
			<li>
				Counts are estimates from browser beacons: known bots are filtered, but
				events are not proof of a human visitor. Check whether your jurisdiction
				requires consent.
			</li>
		</ul>
	);
}

function useSaveConfig(projectId: string) {
	const api = useApi();
	const invalidate = useWebAnalyticsKeys(projectId);
	return api.useMutation("put", "/projects/{id}/web-analytics/config", {
		onSuccess: () => {
			void invalidate();
		},
	});
}

function WebAnalyticsDisabled({
	projectId,
	config,
	canManage,
}: {
	projectId: string;
	config: WebAnalyticsConfig;
	canManage: boolean;
}) {
	const save = useSaveConfig(projectId);
	return (
		<Card>
			<CardHeader>
				<div className="flex items-center gap-2">
					<ShieldCheck className="h-5 w-5 text-emerald-500" />
					<CardTitle>Web analytics is off</CardTitle>
					<Badge variant="secondary">Optional</Badge>
				</div>
				<CardDescription>
					Count pageviews, estimated visitors and sessions from real browsers
					with a lightweight, cookieless script served from your own domain.
					Traffic keeps counting every request either way.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				<PrivacyNotes />
				{canManage ? (
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={save.isPending}
							onClick={() =>
								save.mutate({
									params: { path: { id: projectId } },
									body: { enabled: true, autoInject: config.autoInject },
								})
							}
						>
							{save.isPending ? "Enabling…" : "Enable web analytics"}
						</Button>
						{config.siteToken && (
							<DeleteWebAnalyticsData projectId={projectId} />
						)}
					</div>
				) : (
					<p className="text-muted-foreground text-sm">
						Only organization owners and admins can enable web analytics.
					</p>
				)}
				{save.error && (
					<p role="alert" className="text-destructive text-sm">
						Web analytics could not be enabled. Try again.
					</p>
				)}
			</CardContent>
		</Card>
	);
}

function WebAnalyticsReport({
	projectId,
	timeRange,
}: {
	projectId: string;
	timeRange: AnalyticsTimeRange;
}) {
	const api = useApi();
	const summary = api.useQuery("get", "/projects/{id}/web-analytics/summary", {
		params: { path: { id: projectId }, query: { timeRange } },
	});
	const data = summary.data;
	const loading = summary.isLoading;
	const hourly = data?.bucket === "hour";
	const empty = !loading && data?.pageviews === 0;
	const retry = () => void summary.refetch();
	const show = (value: number | undefined) =>
		summary.error ? "—" : (value?.toLocaleString() ?? "0");

	return (
		<div className="space-y-6">
			{summary.error && (
				<div
					role="alert"
					className="text-destructive flex items-center gap-3 text-sm"
				>
					Web analytics could not be loaded.
					<Button variant="outline" size="sm" onClick={retry}>
						Retry
					</Button>
				</div>
			)}
			<div className="grid gap-4 md:grid-cols-2 lg:grid-cols-5">
				<AnalyticsMetricCard
					title="Estimated visitors"
					description="Distinct daily visitor hashes; not verified people"
					value={show(data?.visitors)}
					icon={Users}
					iconColor="text-blue-500"
					isLoading={loading}
				/>
				<AnalyticsMetricCard
					title="Pageviews"
					description="Browser pageview beacons"
					value={show(data?.pageviews)}
					icon={Eye}
					iconColor="text-green-500"
					isLoading={loading}
				/>
				<AnalyticsMetricCard
					title="Sessions"
					description="Started in this period"
					value={show(data?.sessions)}
					icon={MousePointerClick}
					iconColor="text-purple-500"
					isLoading={loading}
				/>
				<AnalyticsMetricCard
					title="Bounce rate"
					description="Sessions with a single pageview"
					value={formatPercent(data?.bounceRate)}
					icon={LogOut}
					iconColor="text-amber-500"
					isLoading={loading}
				/>
				<AnalyticsMetricCard
					title="Session duration"
					description={
						data?.pagesPerSession
							? `${data.pagesPerSession.toFixed(1)} pages per session`
							: "Average, first to last pageview"
					}
					value={formatMilliseconds(data?.avgSessionDurationMs)}
					icon={Clock}
					iconColor="text-cyan-500"
					isLoading={loading}
				/>
			</div>
			{empty && (
				<Card>
					<CardContent className="flex items-start gap-3 py-6">
						<Globe className="text-muted-foreground mt-0.5 h-5 w-5" />
						<div className="space-y-1 text-sm">
							<p className="font-medium">No browser pageviews yet</p>
							<p className="text-muted-foreground">
								Open your site in a browser to record the first pageview. HTML
								pages are tagged automatically; if your Content-Security-Policy
								blocks the script, add the manual snippet below.
							</p>
						</div>
					</CardContent>
				</Card>
			)}
			<AnalyticsSeriesChart
				title="Pageviews and estimated visitors"
				isLoading={loading}
				series={[
					{
						key: "pageviews",
						label: "Pageviews",
						color: "var(--color-chart-3)",
					},
					{
						key: "visitors",
						label: "Estimated visitors",
						color: "var(--color-chart-1)",
					},
				]}
				data={(data?.series ?? []).map((point) => ({
					timestamp: point.start,
					pageviews: point.pageviews,
					visitors: point.visitors,
				}))}
				formatXAxis={(value) =>
					new Date(value).toLocaleString(
						undefined,
						hourly
							? { hour: "numeric", minute: "2-digit" }
							: { month: "short", day: "numeric" },
					)
				}
				emptyMessage="No pageviews in this period"
			/>
			<div className="grid gap-4 md:grid-cols-2">
				{BREAKDOWNS.map((breakdown) => (
					<WebAnalyticsBreakdown
						key={breakdown.dimension}
						projectId={projectId}
						timeRange={timeRange}
						{...breakdown}
					/>
				))}
			</div>
		</div>
	);
}

function WebAnalyticsBreakdown({
	projectId,
	timeRange,
	dimension,
	title,
	keyLabel,
	countLabel,
	empty,
}: {
	projectId: string;
	timeRange: AnalyticsTimeRange;
	dimension: WebAnalyticsDimension;
	title: string;
	keyLabel: string;
	countLabel: string;
	empty: string;
}) {
	const api = useApi();
	const breakdown = api.useQuery(
		"get",
		"/projects/{id}/web-analytics/breakdown",
		{
			params: {
				path: { id: projectId },
				query: { timeRange, dimension, limit: 10 },
			},
		},
	);
	const retry = () => void breakdown.refetch();
	if (breakdown.error) {
		return (
			<Card>
				<CardHeader>
					<CardTitle className="text-base">{title}</CardTitle>
				</CardHeader>
				<CardContent className="flex items-center gap-3 text-sm">
					<p role="alert" className="text-destructive">
						{title} could not be loaded.
					</p>
					<Button variant="outline" size="sm" onClick={retry}>
						Retry
					</Button>
				</CardContent>
			</Card>
		);
	}
	return (
		<AnalyticsTopPaths
			title={title}
			keyLabel={keyLabel}
			countLabel={countLabel}
			isLoading={breakdown.isLoading}
			paths={(breakdown.data?.rows ?? []).map((row) => ({
				path: row.key ?? empty,
				count: row.count,
			}))}
		/>
	);
}

function DeleteWebAnalyticsData({ projectId }: { projectId: string }) {
	const api = useApi();
	const invalidate = useWebAnalyticsKeys(projectId);
	const [deleteError, setDeleteError] = useState<string>();
	const remove = api.useMutation("delete", "/projects/{id}/web-analytics/data");
	return (
		<DestructiveConfirmation
			title="Delete web analytics data"
			description="This disables web analytics, rotates the site token and permanently deletes all stored pageviews and sessions for this project. Traffic data is not affected."
			trigger="Delete data"
			pending={remove.isPending}
			error={deleteError}
			onConfirm={(done) => {
				setDeleteError(undefined);
				remove.mutate(
					{
						params: { path: { id: projectId } },
						body: { confirmation: "DELETE" },
					},
					{
						onSuccess: () => {
							done();
							void invalidate();
						},
						onError: () => setDeleteError("The data could not be deleted."),
					},
				);
			}}
		/>
	);
}

function WebAnalyticsSettings({
	projectId,
	config,
	canManage,
}: {
	projectId: string;
	config: WebAnalyticsConfig;
	canManage: boolean;
}) {
	const save = useSaveConfig(projectId);
	const update = (body: { enabled: boolean; autoInject: boolean }) =>
		save.mutate({ params: { path: { id: projectId } }, body });

	return (
		<Card>
			<CardHeader>
				<CardTitle>Web analytics settings</CardTitle>
				<CardDescription>
					Separate from Traffic, which counts every request to your deployments.
					Changes reach your sites within about a minute.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-6">
				<div className="flex items-start justify-between gap-4">
					<div className="space-y-1">
						<Label htmlFor="web-analytics-auto-inject">
							Add the script to HTML pages automatically
						</Label>
						<p className="text-muted-foreground text-sm">
							Ploy adds one deferred, first-party script tag to successful HTML
							responses. Pages whose Content-Security-Policy would block it are
							left unchanged.
						</p>
					</div>
					<Switch
						id="web-analytics-auto-inject"
						checked={config.autoInject}
						disabled={!canManage || save.isPending}
						onCheckedChange={(autoInject) =>
							update({ enabled: true, autoInject })
						}
					/>
				</div>
				{config.snippet && (
					<div className="space-y-2">
						<Label>Manual snippet</Label>
						<p className="text-muted-foreground text-sm">
							For pages with a strict Content-Security-Policy (or with automatic
							injection off), add this tag to your HTML, with your nonce if the
							policy uses one. It needs <code>script-src</code> and{" "}
							<code>connect-src</code> to allow your own origin.
						</p>
						<pre className="bg-muted overflow-x-auto rounded-md p-3 text-xs">
							<code>{config.snippet}</code>
						</pre>
					</div>
				)}
				<PrivacyNotes />
				{canManage ? (
					<div className="flex flex-wrap gap-2">
						<Button
							variant="outline"
							size="sm"
							disabled={save.isPending}
							onClick={() =>
								update({ enabled: false, autoInject: config.autoInject })
							}
						>
							Disable web analytics
						</Button>
						<DeleteWebAnalyticsData projectId={projectId} />
					</div>
				) : (
					<p className="text-muted-foreground text-sm">
						Only organization owners and admins can change web analytics
						settings or delete its data.
					</p>
				)}
				{save.error && (
					<p role="alert" className="text-destructive text-sm">
						Settings could not be saved. Try again.
					</p>
				)}
			</CardContent>
		</Card>
	);
}
