"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	Activity,
	ArrowDownToLine,
	ArrowUpRight,
	Globe,
	Radio,
	RefreshCw,
	Server,
	Users,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

import {
	AnalyticsMetricCard,
	AnalyticsSeriesChart,
} from "@/components/analytics";
import { AnalyticsPeople } from "@/components/analytics/analytics-people";
import {
	ProductJourneyView,
	ProductCohortView,
} from "@/components/analytics/product-analytics-journeys";
import { ProductRevenueView } from "@/components/analytics/product-analytics-revenue";
import {
	DestructiveConfirmation,
	ProductAnalyticsSettings,
} from "@/components/analytics/product-analytics-settings";
import {
	AnalyticsTimeRangeSelect,
	type AnalyticsTimeRange,
} from "@/components/analytics/time-range-select";
import { RequestLogsOffNote } from "@/components/request-logs/request-logs-off-notes";
import { projectAnalyticsHref } from "@/lib/analytics-navigation";
import { useDashboardContext } from "@/lib/dashboard-context";
import {
	useProductAnalytics,
	useProductMutation,
	useProductQuery,
	type AnalyticsDimension,
	type AnalyticsWindow,
	type DimensionBreakdown,
	type EventPage,
	type EventSchema,
	type ProductAnalyticsConfig,
	type ProductEvent,
	type ProductOverview,
} from "@/lib/product-analytics";
import { productAnalyticsSeries } from "@/lib/product-analytics-series";

import { canManageOrganization } from "@meetploy/shared";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	Label,
} from "@meetploy/storybook";

const VIEWS = [
	"overview",
	"events",
	"people",
	"acquisition",
	"audiences",
	"funnels",
	"retention",
	"revenue",
	"settings",
] as const;
type View = (typeof VIEWS)[number];
const VIEW_LABELS: Record<View, string> = {
	overview: "Overview",
	events: "Events",
	people: "People",
	acquisition: "Acquisition",
	audiences: "Audiences",
	funnels: "Funnels",
	retention: "Retention",
	revenue: "Revenue",
	settings: "Settings",
};
const RANGE_HOURS: Record<AnalyticsTimeRange, number> = {
	"6h": 6,
	"24h": 24,
	"7d": 168,
	"30d": 720,
};

export function ProductAnalyticsDashboard({
	orgId,
	projectId,
}: {
	orgId: string;
	projectId: string;
}) {
	const search = useSearchParams();
	const requestedView = search.get("productView");
	const view = VIEWS.find((value) => value === requestedView) ?? "overview";
	const [timeRange, setTimeRange] = useState<AnalyticsTimeRange>("7d");
	const [end, setEnd] = useState(() => new Date().toISOString());
	const [refreshing, setRefreshing] = useState(false);
	const client = useQueryClient();
	const config = useProductQuery<ProductAnalyticsConfig>(projectId, "config");
	const { selectedProject } = useDashboardContext();
	const off =
		selectedProject?.requestLogs === "off" && config.data?.enabled !== true;
	const catalog = useProductQuery<{
		events: EventSchema[];
		dimensions: AnalyticsDimension[];
	}>(projectId, "catalog", {}, { enabled: !off });
	const window = {
		start: new Date(
			new Date(end).getTime() - RANGE_HOURS[timeRange] * 3600000,
		).toISOString(),
		end,
	};
	return (
		<div className="space-y-6">
			<div className="flex flex-wrap items-start justify-between gap-4">
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-3">
						<h2 className="text-xl font-semibold tracking-tight">
							Product analytics
						</h2>
						{config.data && (
							<Badge variant={config.data.enabled ? "default" : "secondary"}>
								{config.data.enabled
									? "Collection enabled"
									: "Collection disabled"}
							</Badge>
						)}
					</div>
					<p className="text-muted-foreground max-w-2xl text-sm">
						Understand what happens inside{" "}
						{selectedProject?.name ?? "your product"}. Explicit events,
						audiences, and conversion journeys.
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Button
						variant="outline"
						size="sm"
						disabled={refreshing}
						onClick={() => {
							setEnd(new Date().toISOString());
							setRefreshing(true);
							void client
								.invalidateQueries({
									queryKey: ["product-analytics", projectId],
								})
								.finally(() => setRefreshing(false));
						}}
					>
						<RefreshCw
							className={`mr-2 h-4 w-4 ${refreshing ? "animate-spin" : ""}`}
						/>
						Refresh
					</Button>
					<AnalyticsTimeRangeSelect
						value={timeRange}
						onChange={(value) => {
							setTimeRange(value);
							setEnd(new Date().toISOString());
						}}
					/>
				</div>
			</div>
			<div className="border-border rounded-lg border px-4 py-3 text-xs">
				<p className="text-muted-foreground">
					<span className="text-foreground font-medium">
						Product events, not HTTP requests.
					</span>{" "}
					Anonymous IDs represent browsers or devices, not verified people.
					Verified actors require the signed, consented Ploy Auth adapter;
					identified users are asserted by your app and are never treated as
					verified.
				</p>
			</div>
			<nav
				aria-label="Product analytics views"
				className="border-border overflow-x-auto border-b"
			>
				<div className="flex w-max min-w-full gap-5">
					{VIEWS.map((value) => (
						<Link
							key={value}
							href={projectAnalyticsHref(orgId, projectId, "product", value)}
							aria-current={view === value ? "page" : undefined}
							className={`whitespace-nowrap border-b-2 px-1 pb-3 text-sm font-medium transition-colors ${view === value ? "border-primary text-foreground" : "text-muted-foreground hover:text-foreground border-transparent"}`}
						>
							{VIEW_LABELS[value]}
						</Link>
					))}
				</div>
			</nav>
			{off && <RequestLogsOffNote place="productAnalytics" />}
			{config.error && (
				<QueryError
					error={config.error}
					onRetry={() => {
						void config.refetch();
					}}
				/>
			)}
			{config.data && !config.data.enabled && !off && view !== "settings" && (
				<Card>
					<CardHeader>
						<CardTitle>Start with the events that matter</CardTitle>
						<CardDescription>
							Collection is off by default. Configure explicit event schemas,
							allowed browser origins, and a project publish key to start
							collecting. Historical data remains queryable while collection is
							off.
						</CardDescription>
					</CardHeader>
					<CardContent>
						<Button
							render={
								<Link
									href={projectAnalyticsHref(
										orgId,
										projectId,
										"product",
										"settings",
									)}
								/>
							}
						>
							Configure collection
							<ArrowUpRight className="ml-2 h-4 w-4" />
						</Button>
					</CardContent>
				</Card>
			)}
			{!off && (
				<>
					{view === "overview" && (
						<ProductOverviewView projectId={projectId} window={window} />
					)}
					{view === "people" && (
						<AnalyticsPeople
							key={window.start}
							projectId={projectId}
							window={window}
						/>
					)}
					{view === "events" && (
						<ProductEventsView
							key={window.start}
							projectId={projectId}
							window={window}
							catalog={catalog.data?.events ?? []}
						/>
					)}
					{view === "acquisition" && (
						<ProductDimensionView
							key="acquisition"
							projectId={projectId}
							window={window}
							audience={false}
						/>
					)}
					{view === "audiences" && (
						<div className="space-y-6">
							<ProductDimensionView
								key="audiences"
								projectId={projectId}
								window={window}
								audience
							/>
							<ProductCohortView
								key={window.start}
								projectId={projectId}
								window={window}
								catalog={catalog.data?.events ?? []}
							/>
						</div>
					)}
					{(view === "funnels" || view === "retention") && (
						<ProductJourneyView
							key={`${view}:${window.start}`}
							projectId={projectId}
							window={window}
							catalog={catalog.data?.events ?? []}
							view={view}
						/>
					)}
					{view === "revenue" && (
						<ProductRevenueView
							key={window.start}
							projectId={projectId}
							window={window}
						/>
					)}
				</>
			)}
			{view === "settings" && (
				<ProductAnalyticsSettings projectId={projectId} />
			)}
		</div>
	);
}

function QueryError({ error, onRetry }: { error: Error; onRetry: () => void }) {
	return (
		<div
			role="alert"
			className="border-destructive/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border p-4"
		>
			<p className="text-destructive text-sm">{error.message}</p>
			<Button variant="outline" size="sm" onClick={onRetry}>
				Try again
			</Button>
		</div>
	);
}

function ProductOverviewView({
	projectId,
	window,
}: {
	projectId: string;
	window: AnalyticsWindow;
}) {
	const overview = useProductQuery<ProductOverview>(projectId, "overview", {
		...window,
	});
	const acquisition = useProductQuery<DimensionBreakdown>(
		projectId,
		"dimensions",
		{ ...window, dimension: "utm_source" },
	);
	const values = overview.data;
	return (
		<div className="space-y-6">
			{overview.error && (
				<QueryError
					error={overview.error}
					onRetry={() => {
						void overview.refetch();
					}}
				/>
			)}
			<div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
				<AnalyticsMetricCard
					title="Product events"
					value={values?.events.toLocaleString() ?? "—"}
					description="Accepted events in this period"
					icon={Activity}
					isLoading={overview.isPending}
				/>
				<AnalyticsMetricCard
					title="Anonymous actors"
					value={values?.anonymousActors.toLocaleString() ?? "—"}
					description="Anonymous IDs not linked to an identified person"
					icon={Users}
					iconColor="text-blue-500"
					isLoading={overview.isPending}
				/>
				<AnalyticsMetricCard
					title="Identified people"
					value={values?.identifiedActors?.toLocaleString() ?? "—"}
					description="Asserted with identify(); not verified. Can overlap verified actors, so counts don't add up."
					icon={Users}
					iconColor="text-sky-500"
					isLoading={overview.isPending}
				/>
				<AnalyticsMetricCard
					title="Verified actors"
					value={values?.verifiedActors?.toLocaleString() ?? "—"}
					description="Signed Ploy Auth pseudonyms; never aliased. Can overlap identified people."
					icon={Users}
					iconColor="text-violet-500"
					isLoading={overview.isPending}
				/>
				<AnalyticsMetricCard
					title="Browser events"
					value={values?.browserEvents.toLocaleString() ?? "—"}
					description="Sent with a browser publish key"
					icon={Globe}
					iconColor="text-emerald-500"
					isLoading={overview.isPending}
				/>
				<AnalyticsMetricCard
					title="Server events"
					value={values?.serverEvents.toLocaleString() ?? "—"}
					description="Sent with a secret server key"
					icon={Server}
					iconColor="text-violet-500"
					isLoading={overview.isPending}
				/>
			</div>
			<AnalyticsSeriesChart
				title="Product activity"
				series={[
					{ key: "events", label: "Events", color: "var(--color-chart-1)" },
					{
						key: "anonymousActors",
						label: "Anonymous actors / hour",
						color: "var(--color-chart-2)",
					},
					{
						key: "verifiedActors",
						label: "Verified actors / hour",
						color: "var(--color-chart-3)",
					},
				]}
				data={values ? productAnalyticsSeries(window, values.timeSeries) : []}
				formatXAxis={(value) =>
					new Date(value).toLocaleString("en-GB", {
						day: "2-digit",
						month: "short",
						hour: "2-digit",
						minute: "2-digit",
						timeZone: "UTC",
					})
				}
				isLoading={overview.isPending}
				emptyMessage="No product events in this period. Configure collection or select another period."
			/>
			<div className="grid gap-6 lg:grid-cols-2">
				<Card>
					<CardHeader>
						<CardTitle>Acquisition sources</CardTitle>
						<CardDescription>
							Campaign sources explicitly included with your events.
						</CardDescription>
					</CardHeader>
					<CardContent>
						{acquisition.error ? (
							<QueryError
								error={acquisition.error}
								onRetry={() => {
									void acquisition.refetch();
								}}
							/>
						) : (
							<DimensionRows
								values={acquisition.data?.values ?? []}
								loading={acquisition.isPending}
								label="Source"
							/>
						)}
					</CardContent>
				</Card>
				<Card>
					<CardHeader>
						<CardTitle>Designed around your product</CardTitle>
						<CardDescription>
							Choose the signals you send. Nothing is inferred from request
							traffic.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-5 text-sm">
						<div>
							<p className="font-medium">Explicit, versioned events</p>
							<p className="text-muted-foreground mt-1">
								Event schemas define accepted properties. Unregistered events
								are rejected and configured sensitive properties are redacted.
							</p>
						</div>
						<div>
							<p className="font-medium">Anonymous by design</p>
							<p className="text-muted-foreground mt-1">
								No raw IP addresses, full user agents, or automatic identity
								stitching in product analytics.
							</p>
						</div>
						<div>
							<p className="font-medium">Bounded, project-scoped queries</p>
							<p className="text-muted-foreground mt-1">
								Your selected window is shown in UTC. Retention settings may
								limit available historical data.
							</p>
						</div>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}

function ProductEventsView({
	projectId,
	window,
	catalog,
}: {
	projectId: string;
	window: AnalyticsWindow;
	catalog: EventSchema[];
}) {
	const [name, setName] = useState("");
	const [offset, setOffset] = useState(0);
	const [realtime, setRealtime] = useState(false);
	const [selected, setSelected] = useState<ProductEvent | null>(null);
	const [exporting, setExporting] = useState(false);
	const [exportStatus, setExportStatus] = useState("");
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const request = useProductAnalytics(projectId);
	const events = useProductQuery<EventPage>(
		projectId,
		realtime ? "realtime" : "events",
		realtime ? {} : { ...window, limit: 25, offset, ...(name ? { name } : {}) },
		{ refetchInterval: realtime ? 15000 : false },
	);
	const loadedTotal = realtime ? undefined : events.data?.total;
	useEffect(() => {
		if (loadedTotal !== undefined && offset > 0 && offset >= loadedTotal) {
			setOffset(Math.max(0, Math.floor((loadedTotal - 1) / 25) * 25));
		}
	}, [loadedTotal, offset]);
	const exportEvents = async () => {
		setExporting(true);
		setExportStatus("");
		try {
			const result = await request<{
				events: ProductEvent[];
				total: number;
				truncated: boolean;
			}>("export", { query: { ...window, limit: 1000 } });
			const url = URL.createObjectURL(
				new Blob([JSON.stringify(result, null, 2)], {
					type: "application/json",
				}),
			);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = "product-analytics-events.json";
			anchor.click();
			URL.revokeObjectURL(url);
			setExportStatus(
				result.truncated
					? `Exported 1,000 of ${result.total.toLocaleString()} events. Narrow the window to export the rest.`
					: `Exported ${result.events.length.toLocaleString()} events.`,
			);
		} catch (error) {
			setExportStatus(
				error instanceof Error ? error.message : "Export failed.",
			);
		} finally {
			setExporting(false);
		}
	};
	return (
		<Card>
			<CardHeader>
				<div className="flex flex-wrap items-center justify-between gap-4">
					<div>
						<CardTitle>Event explorer</CardTitle>
						<CardDescription>
							Inspect accepted events and their allowlisted properties.
						</CardDescription>
					</div>
					<div className="flex flex-wrap gap-2">
						<Button
							size="sm"
							variant={realtime ? "default" : "outline"}
							onClick={() => {
								setRealtime(!realtime);
								setOffset(0);
							}}
						>
							<Radio className="mr-2 h-4 w-4" />
							{realtime ? "Live · last 5 minutes" : "Live events"}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={exporting}
							onClick={() => {
								void exportEvents();
							}}
						>
							<ArrowDownToLine className="mr-2 h-4 w-4" />
							{exporting ? "Exporting…" : "Export all events"}
						</Button>
					</div>
				</div>
			</CardHeader>
			<CardContent className="space-y-4">
				{!realtime && (
					<div className="flex flex-wrap items-center gap-3">
						<Label htmlFor="analytics-event-filter">Event</Label>
						<select
							id="analytics-event-filter"
							className="border-input bg-background h-9 max-w-full rounded-md border px-3 text-sm"
							value={name}
							onChange={(event) => {
								setName(event.target.value);
								setOffset(0);
							}}
						>
							<option value="">All events</option>
							{Array.from(new Set(catalog.map((event) => event.name))).map(
								(event) => (
									<option key={event} value={event}>
										{event}
									</option>
								),
							)}
						</select>
						<span className="text-muted-foreground text-xs">
							{window.start.slice(0, 10)} – {window.end.slice(0, 10)} · UTC
						</span>
						{canManage && events.data && events.data.total > 0 && (
							<div className="ml-auto">
								<DeleteMatchingEvents
									projectId={projectId}
									window={window}
									name={name}
									count={events.data.total}
									disabled={events.isFetching}
									onDeleted={() => setOffset(0)}
								/>
							</div>
						)}
					</div>
				)}
				{!canManage && (
					<p className="text-muted-foreground text-xs">
						Only organization owners and admins can delete events.
					</p>
				)}
				{realtime && (
					<p className="text-muted-foreground text-xs">
						Refreshes every 15 seconds. Showing up to 100 events from the last 5
						minutes.
					</p>
				)}
				{exportStatus && (
					<p role="status" className="text-muted-foreground text-sm">
						{exportStatus}
					</p>
				)}
				{events.error ? (
					<QueryError
						error={events.error}
						onRetry={() => {
							void events.refetch();
						}}
					/>
				) : events.isPending ? (
					<p className="text-muted-foreground py-10 text-center text-sm">
						Loading events…
					</p>
				) : events.data?.events.length === 0 ? (
					<p className="text-muted-foreground py-12 text-center text-sm">
						No events match this window and filter.
					</p>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-left text-sm">
							<thead className="text-muted-foreground border-b text-xs">
								<tr>
									<th className="py-3 pr-4 font-medium">Event</th>
									<th className="px-3 py-3 font-medium">Source</th>
									<th className="px-3 py-3 font-medium">Pseudonymous actor</th>
									<th className="px-3 py-3 font-medium">Occurred · UTC</th>
									<th className="py-3 pl-3 font-medium">Details</th>
								</tr>
							</thead>
							<tbody className="divide-y">
								{events.data?.events.map((event) => (
									<tr key={event.eventId}>
										<td className="py-3 pr-4">
											<span className="font-medium">{event.name}</span>
											<span className="text-muted-foreground ml-2 text-xs">
												v{event.version}
											</span>
										</td>
										<td className="px-3 py-3">
											<Badge variant="outline">{event.source}</Badge>
										</td>
										<td className="px-3 py-3 font-mono text-xs">
											{(event.actorId ?? event.anonymousId).slice(0, 12)}…
											<span className="text-muted-foreground mt-1 block font-sans text-[10px]">
												{event.actorId ? "Verified Auth" : "Anonymous"}
											</span>
										</td>
										<td className="whitespace-nowrap px-3 py-3 text-xs">
											{event.occurredAt.replace("T", " ").slice(0, 19)}
										</td>
										<td className="py-3 pl-3">
											<div className="flex gap-1">
												<Button
													variant="ghost"
													size="sm"
													onClick={() => setSelected(event)}
													aria-label={`Inspect ${event.name}`}
												>
													Inspect
												</Button>
												{canManage && (
													<DeleteProductEvent
														projectId={projectId}
														event={event}
													/>
												)}
											</div>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
				{!realtime && (
					<div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
						<span className="text-muted-foreground text-xs">
							{events.data?.total
								? `${String(offset + 1)}–${String(Math.min(offset + 25, events.data.total))} of ${events.data.total.toLocaleString()}`
								: "0 events"}
						</span>
						<div className="flex gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={offset === 0 || events.isFetching}
								onClick={() => setOffset(Math.max(0, offset - 25))}
							>
								Previous
							</Button>
							<Button
								variant="outline"
								size="sm"
								disabled={
									events.isFetching ||
									offset + 25 >= (events.data?.total ?? 0) ||
									offset >= 5000
								}
								onClick={() => setOffset(offset + 25)}
							>
								Next
							</Button>
						</div>
					</div>
				)}
				<Dialog
					open={Boolean(selected)}
					onOpenChange={(open) => {
						if (!open) {
							setSelected(null);
						}
					}}
				>
					<DialogContent className="max-h-[85vh] overflow-y-auto">
						<DialogHeader>
							<DialogTitle>{selected?.name}</DialogTitle>
							<DialogDescription>
								Accepted event properties and dimensions. Actor IDs are
								project-scoped pseudonyms. Verified Auth actors remain separate
								from anonymous history.
							</DialogDescription>
						</DialogHeader>
						{selected && (
							<div className="space-y-4 text-sm">
								<div>
									<p className="text-muted-foreground text-xs">Event ID</p>
									<code className="break-all">{selected.eventId}</code>
								</div>
								<div>
									<p className="text-muted-foreground text-xs">
										{selected.actorId
											? "Verified Ploy Auth actor"
											: "Anonymous browser/device"}
									</p>
									<code className="break-all">
										{selected.actorId ?? selected.anonymousId}
									</code>
								</div>
								<EventProperties
									title="Properties"
									values={selected.properties}
								/>
								<EventProperties
									title="Dimensions"
									values={selected.dimensions}
								/>
							</div>
						)}
					</DialogContent>
				</Dialog>
			</CardContent>
		</Card>
	);
}

interface DeletionResult {
	success: boolean;
	deleted: number;
	deletedPeople: number;
}

function DeleteProductEvent({
	projectId,
	event,
}: {
	projectId: string;
	event: ProductEvent;
}) {
	const remove = useProductMutation<DeletionResult, { confirmation: "DELETE" }>(
		projectId,
		`events/${encodeURIComponent(event.eventId)}`,
		"DELETE",
	);
	return (
		<DestructiveConfirmation
			title={`Delete this ${event.name} event?`}
			description={`The event from ${event.occurredAt.replace("T", " ").slice(0, 19)} UTC is permanently removed from every report, journey and person. If your app sends the same event ID again it is ignored. Monthly quota already used is not refunded.`}
			trigger="Delete"
			triggerLabel="Delete event"
			triggerVariant="ghost"
			pending={remove.isPending}
			error={remove.error?.message}
			onConfirm={(done) =>
				remove.mutate({ confirmation: "DELETE" }, { onSuccess: done })
			}
		/>
	);
}

function DeleteMatchingEvents({
	projectId,
	window,
	name,
	count,
	disabled,
	onDeleted,
}: {
	projectId: string;
	window: AnalyticsWindow;
	name: string;
	count: number;
	disabled: boolean;
	onDeleted: () => void;
}) {
	const remove = useProductMutation<
		DeletionResult,
		{
			confirmation: "DELETE";
			start: string;
			end: string;
			name?: string;
			expectedCount: number;
		}
	>(projectId, "events", "DELETE");
	const label = `${count.toLocaleString()} ${name ? `${name} ` : ""}${count === 1 ? "event" : "events"}`;
	return (
		<DestructiveConfirmation
			title={`Delete ${label}?`}
			description={`Every ${name ? `${name} event` : "event"} listed for ${window.start.replace("T", " ").slice(0, 16)} – ${window.end.replace("T", " ").slice(0, 16)} UTC is permanently removed from every report, journey and person: exactly ${label}. If the count changed since this page loaded, nothing is deleted. Resent event IDs are ignored, and monthly quota already used is not refunded.`}
			trigger={`Delete ${count.toLocaleString()} matching`}
			triggerVariant="outline"
			disabled={disabled}
			pending={remove.isPending}
			error={remove.error?.message}
			onConfirm={(done) =>
				remove.mutate(
					{
						confirmation: "DELETE",
						start: window.start,
						end: window.end,
						...(name ? { name } : {}),
						expectedCount: count,
					},
					{
						onSuccess: () => {
							done();
							onDeleted();
						},
					},
				)
			}
		/>
	);
}

function EventProperties({
	title,
	values,
}: {
	title: string;
	values: Record<string, unknown>;
}) {
	return (
		<div>
			<h3 className="mb-2 font-medium">{title}</h3>
			{Object.keys(values).length === 0 ? (
				<p className="text-muted-foreground">None recorded</p>
			) : (
				<dl className="bg-muted space-y-2 rounded-lg p-3">
					{Object.entries(values).map(([key, value]) => (
						<div key={key} className="flex flex-wrap justify-between gap-2">
							<dt className="text-muted-foreground break-all">{key}</dt>
							<dd className="break-all font-mono text-xs">
								{typeof value === "object" && value !== null
									? JSON.stringify(value)
									: String(value)}
							</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}

function ProductDimensionView({
	projectId,
	window,
	audience,
}: {
	projectId: string;
	window: AnalyticsWindow;
	audience: boolean;
}) {
	const [dimension, setDimension] = useState<AnalyticsDimension>(
		audience ? "device" : "utm_source",
	);
	const result = useProductQuery<DimensionBreakdown>(projectId, "dimensions", {
		...window,
		dimension,
	});
	const dimensions: { value: AnalyticsDimension; label: string }[] = audience
		? [
				{ value: "device", label: "Device" },
				{ value: "country", label: "Country" },
			]
		: [
				{ value: "utm_source", label: "Campaign source" },
				{ value: "utm_medium", label: "Campaign medium" },
				{ value: "utm_campaign", label: "Campaign" },
				{ value: "referrer", label: "Referrer" },
				{ value: "path", label: "Path" },
				{ value: "utm_term", label: "Campaign term" },
				{ value: "utm_content", label: "Campaign content" },
			];
	return (
		<Card>
			<CardHeader>
				<CardTitle>
					{audience ? "Audience dimensions" : "Acquisition"}
				</CardTitle>
				<CardDescription>
					{audience
						? "Count anonymous IDs and verified Auth pseudonyms separately by supplied device or country. These are not customer profiles or verified locations."
						: "Understand the sources, campaigns, and pages explicitly included with your events. Missing dimensions are not inferred from request traffic."}
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				<div className="flex flex-wrap items-center gap-3">
					<Label htmlFor="analytics-dimension">Break down by</Label>
					<select
						id="analytics-dimension"
						value={dimension}
						onChange={(event) => {
							const selected = dimensions.find(
								(item) => item.value === event.target.value,
							);
							if (selected) {
								setDimension(selected.value);
							}
						}}
						className="border-input bg-background h-9 rounded-md border px-3 text-sm"
					>
						{dimensions.map((item) => (
							<option key={item.value} value={item.value}>
								{item.label}
							</option>
						))}
					</select>
				</div>
				{result.error ? (
					<QueryError
						error={result.error}
						onRetry={() => {
							void result.refetch();
						}}
					/>
				) : (
					<DimensionRows
						values={result.data?.values ?? []}
						loading={result.isPending}
						label={
							dimensions.find((item) => item.value === dimension)?.label ??
							dimension
						}
					/>
				)}
			</CardContent>
		</Card>
	);
}

function DimensionRows({
	values,
	loading,
	label,
}: {
	values: DimensionBreakdown["values"];
	loading: boolean;
	label: string;
}) {
	if (loading) {
		return (
			<p className="text-muted-foreground py-8 text-center text-sm">
				Loading breakdown…
			</p>
		);
	}
	if (values.length === 0) {
		return (
			<p className="text-muted-foreground py-8 text-center text-sm">
				No recorded values for this dimension in the selected period.
			</p>
		);
	}
	const max = Math.max(...values.map((value) => value.events), 1);
	return (
		<div className="overflow-x-auto">
			<table className="w-full text-left text-sm">
				<thead className="text-muted-foreground border-b text-xs">
					<tr>
						<th className="pb-3 pr-4 font-medium">{label}</th>
						<th className="px-3 pb-3 text-right font-medium">Events</th>
						<th className="px-3 pb-3 text-right font-medium">
							Anonymous actors
						</th>
						<th className="pb-3 pl-3 text-right font-medium">
							Verified actors
						</th>
					</tr>
				</thead>
				<tbody className="divide-y">
					{values.map((value) => (
						<tr key={value.value}>
							<td className="relative min-w-32 py-3 pr-4">
								<div
									className="bg-primary/5 absolute inset-y-2 left-0 rounded"
									style={{ width: `${String((value.events / max) * 100)}%` }}
								/>
								<span className="relative break-all">{value.value}</span>
							</td>
							<td className="px-3 py-3 text-right tabular-nums">
								{value.events.toLocaleString()}
							</td>
							<td className="py-3 pl-3 text-right tabular-nums">
								{value.anonymousActors.toLocaleString()}
							</td>
							<td className="py-3 pl-3 text-right tabular-nums">
								{value.verifiedActors.toLocaleString()}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}
