"use client";

import { BadgeDollarSign } from "lucide-react";
import { useEffect, useState } from "react";

import { DestructiveConfirmation } from "@/components/analytics/product-analytics-settings";
import { formatRevenueMinor } from "@/lib/analytics-format";
import { useDashboardContext } from "@/lib/dashboard-context";
import {
	useProductMutation,
	useProductQuery,
	type AnalyticsWindow,
} from "@/lib/product-analytics";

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
} from "@meetploy/storybook";

interface RevenueCurrency {
	currency: string;
	purchases: number;
	refunds: number;
	purchasesMinor: string;
	refundsMinor: string;
	netMinor: string;
}

interface RevenueEvent {
	eventId: string;
	name: string;
	occurredAt: string;
	receivedAt: string;
	currency: string;
	amountMinor: number;
}

interface RevenueSource {
	id: string;
	name: string;
	createdAt: string;
	revokedAt: string | null;
}

export function ProductRevenueView({
	projectId,
	window,
}: {
	projectId: string;
	window: AnalyticsWindow;
}) {
	const overview = useProductQuery<{ currencies: RevenueCurrency[] }>(
		projectId,
		"revenue/overview",
		{ ...window },
	);
	const [currency, setCurrency] = useState("");
	const [offset, setOffset] = useState(0);
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const events = useProductQuery<{
		events: RevenueEvent[];
		total: number;
		limit: number;
		offset: number;
	}>(projectId, "revenue/events", {
		...window,
		limit: 25,
		offset,
		...(currency ? { currency } : {}),
	});
	const loadedTotal = events.data?.total;
	useEffect(() => {
		if (loadedTotal !== undefined && offset > 0 && offset >= loadedTotal) {
			setOffset(Math.max(0, Math.floor((loadedTotal - 1) / 25) * 25));
		}
	}, [loadedTotal, offset]);
	return (
		<div className="space-y-6">
			{overview.error && (
				<p role="alert" className="text-destructive text-sm">
					{overview.error.message}
				</p>
			)}
			{overview.isPending ? (
				<p className="text-muted-foreground py-8">Loading revenue…</p>
			) : overview.data?.currencies.length === 0 ? (
				<Card>
					<CardHeader>
						<CardTitle>No revenue in this period</CardTitle>
						<CardDescription>
							Add revenue to the events your server sends with a server key, for
							example a purchase event with{" "}
							<code>{'revenue: { amountMinor: 1999, currency: "USD" }'}</code>.
							Send refunds as <code>$refund</code> with a negative amount.
							Browser keys cannot send revenue.
						</CardDescription>
					</CardHeader>
				</Card>
			) : (
				<div className="grid gap-4 lg:grid-cols-2">
					{overview.data?.currencies.map((row) => (
						<Card key={row.currency}>
							<CardHeader>
								<div className="flex items-center justify-between">
									<CardTitle className="flex items-center gap-2">
										<BadgeDollarSign className="h-5 w-5" />
										{row.currency}
									</CardTitle>
									<Badge variant="outline">Server events</Badge>
								</div>
								<CardDescription>
									Net recorded in this retained window
								</CardDescription>
							</CardHeader>
							<CardContent className="space-y-5">
								<p className="break-all text-3xl font-semibold tabular-nums">
									{formatRevenueMinor(row.netMinor, row.currency)}
								</p>
								<dl className="grid grid-cols-2 gap-4 text-sm">
									<div>
										<dt className="text-muted-foreground">
											Purchases · {row.purchases.toLocaleString()}
										</dt>
										<dd className="mt-1 font-medium tabular-nums">
											{formatRevenueMinor(row.purchasesMinor, row.currency)}
										</dd>
									</div>
									<div>
										<dt className="text-muted-foreground">
											Refunds · {row.refunds.toLocaleString()}
										</dt>
										<dd className="mt-1 font-medium tabular-nums">
											{formatRevenueMinor(row.refundsMinor, row.currency)}
										</dd>
									</div>
								</dl>
								<p className="text-muted-foreground border-t pt-4 text-xs">
									A refund may precede its purchase in this window. Negative net
									is valid; this sums retained events, not a billing balance.
								</p>
							</CardContent>
						</Card>
					))}
				</div>
			)}
			<Card>
				<CardHeader>
					<CardTitle>Revenue ledger</CardTitle>
					<CardDescription>
						Every retained event that carries revenue. Amounts keep the
						currency’s minor-unit precision.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<div className="flex flex-wrap items-center gap-3">
						<Label htmlFor="revenue-currency">Currency</Label>
						<select
							id="revenue-currency"
							className="border-input bg-background h-9 rounded-md border px-3 text-sm"
							value={currency}
							onChange={(event) => {
								setCurrency(event.target.value);
								setOffset(0);
							}}
						>
							<option value="">All currencies (not summed)</option>
							{overview.data?.currencies.map((row) => (
								<option key={row.currency} value={row.currency}>
									{row.currency}
								</option>
							))}
						</select>
						{canManage && events.data && events.data.total > 0 && (
							<div className="ml-auto">
								<DeleteMatchingEvents
									projectId={projectId}
									window={window}
									currency={currency}
									count={events.data.total}
									disabled={events.isFetching}
									onDeleted={() => setOffset(0)}
								/>
							</div>
						)}
					</div>
					<p className="text-muted-foreground text-xs">
						{canManage
							? "Deleting an event removes it from these totals. If your server sends the same event again, it is ignored."
							: "Only organization owners and admins can delete revenue events."}
					</p>
					{events.error ? (
						<p role="alert" className="text-destructive text-sm">
							{events.error.message}
						</p>
					) : events.isPending ? (
						<p className="text-muted-foreground py-8 text-sm">
							Loading ledger…
						</p>
					) : events.data?.events.length === 0 ? (
						<p className="text-muted-foreground py-8 text-center text-sm">
							No revenue events match this window and currency.
						</p>
					) : (
						<div className="overflow-x-auto">
							<table className="w-full text-left text-sm">
								<thead className="text-muted-foreground border-b text-xs">
									<tr>
										<th className="py-3 pr-3 font-medium">Event</th>
										<th className="px-3 py-3 font-medium">Amount</th>
										<th className="py-3 pl-3 font-medium">Occurred · UTC</th>
										{canManage && (
											<th className="py-3 pl-3 font-medium">
												<span className="sr-only">Actions</span>
											</th>
										)}
									</tr>
								</thead>
								<tbody className="divide-y">
									{events.data?.events.map((event) => (
										<tr key={event.eventId}>
											<td className="py-3 pr-3">
												<Badge variant="outline">{event.name}</Badge>
											</td>
											<td className="whitespace-nowrap px-3 py-3 tabular-nums">
												{formatRevenueMinor(event.amountMinor, event.currency)}
											</td>
											<td className="whitespace-nowrap py-3 pl-3 text-xs">
												{event.occurredAt.replace("T", " ").slice(0, 19)}
											</td>
											{canManage && (
												<td className="py-3 pl-3 text-right">
													<DeleteRevenueEvent
														projectId={projectId}
														event={event}
													/>
												</td>
											)}
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
					<div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
						<span className="text-muted-foreground text-xs">
							{(events.data?.total ?? 0).toLocaleString()} revenue events
						</span>
						<div className="flex gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={offset === 0 || events.isFetching}
								onClick={() => setOffset(Math.max(0, offset - 25))}
							>
								Previous
							</Button>
							<Button
								size="sm"
								variant="outline"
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
				</CardContent>
			</Card>
			<LegacyRevenueSources projectId={projectId} />
		</div>
	);
}

function DeleteRevenueEvent({
	projectId,
	event,
}: {
	projectId: string;
	event: RevenueEvent;
}) {
	const remove = useProductMutation<
		{ success: boolean; deleted: number },
		{ confirmation: "DELETE" }
	>(projectId, `revenue/events/${encodeURIComponent(event.eventId)}`, "DELETE");
	const amount = formatRevenueMinor(event.amountMinor, event.currency);
	return (
		<DestructiveConfirmation
			title={`Delete this ${event.name} event?`}
			description={`The ${amount} ${event.name} from ${event.occurredAt.replace("T", " ").slice(0, 19)} UTC is permanently removed from revenue totals. If your server sends it again, it is ignored.`}
			trigger="Delete"
			triggerLabel="Delete revenue event"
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
	currency,
	count,
	disabled,
	onDeleted,
}: {
	projectId: string;
	window: AnalyticsWindow;
	currency: string;
	count: number;
	disabled: boolean;
	onDeleted: () => void;
}) {
	const remove = useProductMutation<
		{ success: boolean; deleted: number },
		{
			confirmation: "DELETE";
			start: string;
			end: string;
			currency?: string;
			expectedCount: number;
		}
	>(projectId, "revenue/events", "DELETE");
	const label = `${count.toLocaleString()} ${currency ? `${currency} ` : ""}${count === 1 ? "revenue event" : "revenue events"}`;
	return (
		<DestructiveConfirmation
			title={`Delete ${label}?`}
			description={`Every ${currency ? `${currency} ` : ""}revenue event listed for ${window.start.replace("T", " ").slice(0, 16)} – ${window.end.replace("T", " ").slice(0, 16)} UTC is permanently removed from revenue totals: exactly ${label}. If the count changed since this page loaded, nothing is deleted. Events your server sends again are ignored.`}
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
						...(currency ? { currency } : {}),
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

/** Bridges created before revenue moved onto server events; shown only while one exists. */
function LegacyRevenueSources({ projectId }: { projectId: string }) {
	const sources = useProductQuery<{ sources: RevenueSource[] }>(
		projectId,
		"revenue/sources",
	);
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	if (!sources.data?.sources.length) {
		return null;
	}
	return (
		<Card>
			<CardHeader>
				<CardTitle>Legacy signed bridges</CardTitle>
				<CardDescription>
					Signed bridge facts are stored as server events. Send revenue on
					server events instead, then revoke the bridge.
				</CardDescription>
			</CardHeader>
			<CardContent className="divide-y">
				{sources.data.sources.map((source) => (
					<div
						key={source.id}
						className="flex flex-wrap items-center gap-3 py-4"
					>
						<div className="min-w-0 flex-1">
							<p className="font-medium">{source.name}</p>
							<p className="text-muted-foreground text-xs">
								Created {source.createdAt.slice(0, 10)}
							</p>
						</div>
						<Badge variant="outline">
							{source.revokedAt ? "Revoked" : "Active"}
						</Badge>
						{canManage && (
							<div className="flex flex-wrap gap-2">
								{!source.revokedAt && (
									<RevenueSourceAction
										projectId={projectId}
										source={source}
										action="revoke"
									/>
								)}
								<RevenueSourceAction
									projectId={projectId}
									source={source}
									action="delete"
								/>
							</div>
						)}
					</div>
				))}
			</CardContent>
		</Card>
	);
}

function RevenueSourceAction({
	projectId,
	source,
	action,
}: {
	projectId: string;
	source: RevenueSource;
	action: "revoke" | "delete";
}) {
	const mutation = useProductMutation<
		{ success: boolean },
		{ confirmation: "DELETE" }
	>(
		projectId,
		`revenue/sources/${encodeURIComponent(source.id)}/${action}`,
		"POST",
	);
	const label = action === "revoke" ? "Revoke bridge" : "Delete bridge";
	return (
		<DestructiveConfirmation
			title={`${label}: ${source.name}?`}
			description={
				action === "revoke"
					? "This bridge stops accepting revenue facts immediately. Revenue it already delivered stays in your events."
					: "This bridge is permanently removed. Revenue it already delivered stays in your events."
			}
			trigger={label}
			pending={mutation.isPending}
			error={mutation.error?.message}
			onConfirm={(done) =>
				mutation.mutate({ confirmation: "DELETE" }, { onSuccess: () => done() })
			}
		/>
	);
}
