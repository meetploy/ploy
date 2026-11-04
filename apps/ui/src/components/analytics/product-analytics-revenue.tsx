"use client";

import { BadgeDollarSign, ShieldCheck } from "lucide-react";
import { useState } from "react";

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
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
} from "@meetploy/storybook";

interface RevenueCurrency {
	currency: string;
	purchases: number;
	refunds: number;
	purchasesMinor: string;
	refundsMinor: string;
	netMinor: string;
	subscriptionEvents: number;
	mrrMinor: null;
}

interface RevenueEvent {
	sourceId: string;
	eventId: string;
	kind: string;
	occurredAt: string;
	receivedAt: string;
	currency: string;
	amountMinor: number;
	referenceHash: string;
	subscriptionStatus: "active" | "paused" | "canceled" | null;
}

interface RevenueSource {
	id: string;
	name: string;
	createdAt: string;
	revokedAt: string | null;
	lawfulBasisAcknowledgedAt: string;
}

export function ProductRevenueView({
	projectId,
	window,
}: {
	projectId: string;
	window: AnalyticsWindow;
}) {
	const overview = useProductQuery<{
		currencies: RevenueCurrency[];
		authoritative: true;
		adapter: "signed_bridge";
		mrrAvailable: false;
	}>(projectId, "revenue/overview", { ...window });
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
	return (
		<div className="space-y-6">
			<div className="border-border rounded-lg border p-4 text-sm">
				<p className="flex items-center gap-2 font-medium">
					<ShieldCheck className="h-4 w-4" /> Verified server facts, separate
					from browser events
				</p>
				<p className="text-muted-foreground mt-2">
					Your server must verify the upstream provider before signing
					normalized revenue facts. Browser events never count as authoritative
					revenue. Currencies stay separate; recurring revenue is not inferred.
				</p>
			</div>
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
						<CardTitle>No verified revenue in this period</CardTitle>
						<CardDescription>
							Connect a signed server bridge below to receive verified purchase,
							refund, and subscription lifecycle facts. No provider adapter is
							enabled automatically.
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
									<Badge variant="outline">Signed server facts</Badge>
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
									<div>
										<dt className="text-muted-foreground">
											Subscription lifecycle facts
										</dt>
										<dd className="mt-1 font-medium tabular-nums">
											{row.subscriptionEvents.toLocaleString()}
										</dd>
									</div>
									<div>
										<dt className="text-muted-foreground">
											Monthly recurring revenue
										</dt>
										<dd className="mt-1 font-medium">Not calculated</dd>
									</div>
								</dl>
								<p className="text-muted-foreground border-t pt-4 text-xs">
									A refund may precede its purchase in this window. Negative net
									is valid; this is a retained event ledger, not a billing
									balance.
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
						Verified purchase, refund, and subscription lifecycle events.
						Amounts retain the source currency’s minor-unit precision.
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
								<DeleteMatchingFacts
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
							? "Deleting a fact removes it from these totals. If your server signs and sends the same fact again, it is ignored."
							: "Only organization owners and admins can delete revenue facts."}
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
							No revenue facts match this window and currency.
						</p>
					) : (
						<div className="overflow-x-auto">
							<table className="w-full text-left text-sm">
								<thead className="text-muted-foreground border-b text-xs">
									<tr>
										<th className="py-3 pr-3 font-medium">Fact</th>
										<th className="px-3 py-3 font-medium">Amount</th>
										<th className="px-3 py-3 font-medium">Subscription</th>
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
										<tr key={`${event.sourceId}:${event.eventId}`}>
											<td className="py-3 pr-3">
												<Badge variant="outline">{event.kind}</Badge>
											</td>
											<td className="whitespace-nowrap px-3 py-3 tabular-nums">
												{formatRevenueMinor(event.amountMinor, event.currency)}
											</td>
											<td className="px-3 py-3">
												{event.subscriptionStatus ?? "—"}
											</td>
											<td className="whitespace-nowrap py-3 pl-3 text-xs">
												{event.occurredAt.replace("T", " ").slice(0, 19)}
											</td>
											{canManage && (
												<td className="py-3 pl-3 text-right">
													<DeleteRevenueFact
														projectId={projectId}
														fact={event}
														onDeleted={() => {
															if (events.data?.events.length === 1) {
																setOffset(Math.max(0, offset - 25));
															}
														}}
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
							{(events.data?.total ?? 0).toLocaleString()} recorded facts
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
			<RevenueSources projectId={projectId} />
		</div>
	);
}

function DeleteRevenueFact({
	projectId,
	fact,
	onDeleted,
}: {
	projectId: string;
	fact: RevenueEvent;
	onDeleted: () => void;
}) {
	const remove = useProductMutation<
		{ success: boolean; deleted: number },
		{ confirmation: "DELETE" }
	>(
		projectId,
		`revenue/events/${encodeURIComponent(fact.sourceId)}/${encodeURIComponent(fact.eventId)}`,
		"DELETE",
	);
	const amount = formatRevenueMinor(fact.amountMinor, fact.currency);
	return (
		<DestructiveConfirmation
			title={`Delete this ${fact.kind} fact?`}
			description={`The ${amount} ${fact.kind} from ${fact.occurredAt.replace("T", " ").slice(0, 19)} UTC is permanently removed from revenue totals. If your server signs and sends it again, it is ignored.`}
			trigger="Delete"
			triggerLabel={`Delete ${amount} ${fact.kind}`}
			triggerVariant="ghost"
			pending={remove.isPending}
			error={remove.error?.message}
			onConfirm={(done) =>
				remove.mutate(
					{ confirmation: "DELETE" },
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

function DeleteMatchingFacts({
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
	const label = `${count.toLocaleString()} ${currency ? `${currency} ` : ""}${count === 1 ? "fact" : "facts"}`;
	return (
		<DestructiveConfirmation
			title={`Delete ${label}?`}
			description={`Every ${currency ? `${currency} ` : ""}fact listed for ${window.start.replace("T", " ").slice(0, 16)} – ${window.end.replace("T", " ").slice(0, 16)} UTC is permanently removed from revenue totals: exactly ${label}. If the count changed since this page loaded, nothing is deleted. Facts your server sends again are ignored.`}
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

function RevenueSources({ projectId }: { projectId: string }) {
	const sources = useProductQuery<{ sources: RevenueSource[] }>(
		projectId,
		"revenue/sources",
	);
	const { selectedOrganization } = useDashboardContext();
	const canManage = canManageOrganization(selectedOrganization?.userRole);
	const [name, setName] = useState("");
	const [acknowledged, setAcknowledged] = useState(false);
	const [secret, setSecret] = useState("");
	const [copyStatus, setCopyStatus] = useState("");
	const create = useProductMutation<
		{ id: string; name: string; createdAt: string; signingSecret: string },
		{ name: string; lawfulBasisAcknowledged: true }
	>(projectId, "revenue/sources", "POST");
	return (
		<Card>
			<CardHeader>
				<CardTitle>Signed server bridges</CardTitle>
				<CardDescription>
					Explicitly enrolled by an organization owner or admin. This enrollment
					is separate from browser analytics consent.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				{canManage ? (
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault();
							create.mutate(
								{ name, lawfulBasisAcknowledged: true },
								{
									onSuccess: (result) => {
										setSecret(result.signingSecret);
										setName("");
										setAcknowledged(false);
										setCopyStatus("");
									},
								},
							);
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="revenue-source-name">Bridge name</Label>
							<Input
								id="revenue-source-name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								maxLength={64}
								required
								placeholder="Verified billing bridge"
							/>
						</div>
						<Label className="flex items-start gap-3 text-sm">
							<input
								className="mt-1 shrink-0"
								type="checkbox"
								checked={acknowledged}
								onChange={(event) => setAcknowledged(event.target.checked)}
							/>
							<span>
								I confirm that my server verifies the upstream provider and that
								I have a lawful basis to send these revenue facts without
								personal customer identifiers.
							</span>
						</Label>
						<Button
							type="submit"
							disabled={!name.trim() || !acknowledged || create.isPending}
						>
							{create.isPending ? "Creating…" : "Create server bridge"}
						</Button>
					</form>
				) : (
					<p className="text-muted-foreground text-sm">
						Only organization owners and admins can enroll or manage revenue
						sources.
					</p>
				)}
				{create.error && (
					<p role="alert" className="text-destructive text-sm">
						{create.error.message}
					</p>
				)}
				{sources.error ? (
					<p role="alert" className="text-destructive text-sm">
						{sources.error.message}
					</p>
				) : sources.isPending ? (
					<p className="text-muted-foreground text-sm">Loading sources…</p>
				) : sources.data?.sources.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						No signed server bridges configured.
					</p>
				) : (
					<div className="divide-y">
						{sources.data?.sources.map((source) => (
							<div
								key={source.id}
								className="flex flex-wrap items-center gap-3 py-4"
							>
								<div className="min-w-0 flex-1">
									<p className="font-medium">{source.name}</p>
									<p className="text-muted-foreground text-xs">
										Lawful basis acknowledged ·{" "}
										{source.lawfulBasisAcknowledgedAt.slice(0, 10)}
									</p>
								</div>
								<Badge variant="outline">
									{source.revokedAt ? "Revoked" : "Enrolled"}
								</Badge>
								{canManage && (
									<div className="flex flex-wrap gap-2">
										{!source.revokedAt && (
											<>
												<RevenueSourceAction
													projectId={projectId}
													source={source}
													action="rotate"
													onSecret={setSecret}
												/>
												<RevenueSourceAction
													projectId={projectId}
													source={source}
													action="revoke"
													onSecret={setSecret}
												/>
											</>
										)}
										<RevenueSourceAction
											projectId={projectId}
											source={source}
											action="delete"
											onSecret={setSecret}
										/>
									</div>
								)}
							</div>
						))}
					</div>
				)}
			</CardContent>
			<Dialog
				open={Boolean(secret)}
				onOpenChange={(open) => {
					if (!open) {
						setSecret("");
					}
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Save your bridge signing secret</DialogTitle>
						<DialogDescription>
							Shown once. Keep this secret only on the server that verifies
							upstream payment facts. Never include it in browser code.
						</DialogDescription>
					</DialogHeader>
					<code className="bg-muted break-all rounded p-3 text-xs">
						{secret}
					</code>
					{copyStatus && (
						<p role="status" className="text-sm">
							{copyStatus}
						</p>
					)}
					<DialogFooter>
						<Button
							onClick={() => {
								void navigator.clipboard.writeText(secret).then(
									() => setCopyStatus("Copied"),
									() =>
										setCopyStatus(
											"Copy the secret manually; clipboard is unavailable.",
										),
								);
							}}
						>
							Copy secret
						</Button>
						<Button variant="outline" onClick={() => setSecret("")}>
							Close
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</Card>
	);
}

function RevenueSourceAction({
	projectId,
	source,
	action,
	onSecret,
}: {
	projectId: string;
	source: RevenueSource;
	action: "rotate" | "revoke" | "delete";
	onSecret: (secret: string) => void;
}) {
	const mutation = useProductMutation<
		{ success: boolean; signingSecret?: string },
		{ confirmation: "DELETE" }
	>(
		projectId,
		`revenue/sources/${encodeURIComponent(source.id)}/${action}`,
		"POST",
	);
	const label =
		action === "rotate"
			? "Rotate secret"
			: action === "revoke"
				? "Revoke source"
				: "Delete source";
	return (
		<DestructiveConfirmation
			title={`${label}: ${source.name}?`}
			description={
				action === "rotate"
					? "The current signing secret will stop working immediately. Update your server bridge with the new one-time secret."
					: action === "revoke"
						? "This source will stop accepting revenue facts immediately. Existing retained facts are preserved."
						: "This source and its associated retained revenue facts will be permanently removed. This cannot be undone."
			}
			trigger={label}
			pending={mutation.isPending}
			error={mutation.error?.message}
			onConfirm={(done) =>
				mutation.mutate(
					{ confirmation: "DELETE" },
					{
						onSuccess: (result) => {
							if (result.signingSecret) {
								onSecret(result.signingSecret);
							}
							done();
						},
					},
				)
			}
		/>
	);
}
