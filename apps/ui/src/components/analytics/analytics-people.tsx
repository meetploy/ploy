"use client";

import { ShieldCheck, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { DestructiveConfirmation } from "@/components/analytics/product-analytics-settings";
import {
	JOURNEY_KIND_LABELS,
	journeyTimeline,
	SENSITIVE_ANALYTICS_CLASS,
	personAssertionDescription,
	personAssertionLabel,
	type JourneyItem,
} from "@/lib/analytics-journey";
import { useDashboardContext } from "@/lib/dashboard-context";
import {
	useProductMutation,
	useProductQuery,
	useProductSearch,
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
	Input,
	Label,
} from "@meetploy/storybook";

import type { paths } from "@/lib/api/v1";

type People =
	paths["/projects/{projectId}/product-analytics/people/search"]["post"]["responses"][200]["content"]["application/json"];
type Journey =
	paths["/projects/{projectId}/product-analytics/journey"]["get"]["responses"][200]["content"]["application/json"];
type Visits =
	paths["/projects/{projectId}/product-analytics/visits"]["get"]["responses"][200]["content"]["application/json"];
type JourneySubject = { personId: string } | { webEventId: string };

const PEOPLE_PAGE_SIZE = 25;
const VISITS_PAGE_SIZE = 25;
const JOURNEY_PAGE_SIZE = 50;
const SETTINGS_HREF = "?view=product&productView=settings";

export function AnalyticsPeople({
	projectId,
	window,
}: {
	projectId: string;
	window: AnalyticsWindow;
}) {
	const [search, setSearch] = useState("");
	const [organizationId, setOrganizationId] = useState("");
	const [applied, setApplied] = useState({ search: "", organizationId: "" });
	const [offset, setOffset] = useState(0);
	const [personId, setPersonId] = useState<string>();
	const people = useProductSearch<People>(projectId, "people/search", {
		...(applied.search && { search: applied.search }),
		...(applied.organizationId && { organizationId: applied.organizationId }),
		offset,
		limit: PEOPLE_PAGE_SIZE,
	});
	const apply = (next: { search: string; organizationId: string }) => {
		setSearch(next.search);
		setOrganizationId(next.organizationId);
		setApplied(next);
		setOffset(0);
		setPersonId(undefined);
	};
	const filtered = Boolean(applied.search || applied.organizationId);
	return (
		<div className={`space-y-6 ${SENSITIVE_ANALYTICS_CLASS}`}>
			<Card>
				<CardHeader>
					<CardTitle>People</CardTitle>
					<CardDescription>
						Find someone your app identified by their exact user ID, email or
						organization ID, then inspect their activity.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-5">
					<IdentityPrivacyNote />
					<form
						role="search"
						className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
						onSubmit={(event) => {
							event.preventDefault();
							apply({
								search: search.trim(),
								organizationId: organizationId.trim(),
							});
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="analytics-person-search">
								User ID, email or organization ID
							</Label>
							<Input
								id="analytics-person-search"
								value={search}
								onChange={(event) => setSearch(event.target.value)}
								maxLength={254}
								autoComplete="off"
								spellCheck={false}
								placeholder="Exact match, e.g. user_123"
							/>
						</div>
						<div className="space-y-2">
							<Label htmlFor="analytics-person-org">
								Organization filter (optional)
							</Label>
							<Input
								id="analytics-person-org"
								value={organizationId}
								onChange={(event) => setOrganizationId(event.target.value)}
								maxLength={128}
								autoComplete="off"
								spellCheck={false}
								placeholder="Your customer's organization ID"
							/>
						</div>
						<div className="flex gap-2">
							<Button type="submit">Search</Button>
							{filtered && (
								<Button
									type="button"
									variant="outline"
									onClick={() => apply({ search: "", organizationId: "" })}
								>
									Clear
								</Button>
							)}
						</div>
					</form>
					{people.isPending ? (
						<p className="text-muted-foreground text-sm">Loading people…</p>
					) : people.error ? (
						<QueryFailure
							error={people.error}
							retry={() => {
								void people.refetch();
							}}
						/>
					) : !people.data?.people.length ? (
						<div className="border-border rounded-lg border border-dashed p-6 text-center text-sm">
							{filtered ? (
								<p className="text-muted-foreground">
									No one matches exactly. IDs are case-sensitive and partial
									matches are not supported.
								</p>
							) : (
								<p className="text-muted-foreground">
									No identified people yet.{" "}
									<Link href={SETTINGS_HREF} className="text-primary">
										Enable identified users
									</Link>
									, collect consent, and call identify() after sign-in.
								</p>
							)}
						</div>
					) : (
						<ul aria-label="People" className="divide-border divide-y">
							{people.data.people.map((person) => {
								const selected = personId === person.id;
								return (
									<li
										key={person.id}
										className={`flex flex-wrap items-center gap-x-4 gap-y-2 py-3 ${selected ? "bg-muted/50 -mx-3 px-3" : ""}`}
									>
										<div className="min-w-0 flex-1 basis-56 space-y-1">
											<p className="break-all font-medium">
												{person.distinctId}
											</p>
											<p className="text-muted-foreground break-all text-xs">
												{person.email ?? "No email"}
											</p>
										</div>
										<div className="flex min-w-0 basis-56 flex-wrap items-center gap-2 text-xs">
											{person.organizationId ? (
												<button
													type="button"
													className="text-foreground max-w-56 truncate underline decoration-dotted underline-offset-4 hover:decoration-solid"
													title={`Only people in organization ${person.organizationId}`}
													onClick={() =>
														apply({
															search: "",
															organizationId: person.organizationId ?? "",
														})
													}
												>
													Org {person.organizationId}
												</button>
											) : (
												<span className="text-muted-foreground">
													No organization
												</span>
											)}
											<Badge
												variant="outline"
												title={personAssertionDescription(person.assertion)}
											>
												{personAssertionLabel(person.assertion)}
											</Badge>
										</div>
										<p className="text-muted-foreground whitespace-nowrap text-xs">
											Last seen{" "}
											<time dateTime={person.lastSeenAt}>
												{new Date(person.lastSeenAt).toLocaleString()}
											</time>
										</p>
										<Button
											size="sm"
											variant={selected ? "default" : "outline"}
											aria-pressed={selected}
											onClick={() => setPersonId(person.id)}
										>
											View activity
										</Button>
									</li>
								);
							})}
						</ul>
					)}
					<Pager
						offset={offset}
						hasMore={Boolean(people.data?.hasMore)}
						busy={people.isFetching}
						onChange={setOffset}
						pageSize={PEOPLE_PAGE_SIZE}
					/>
				</CardContent>
			</Card>
			{personId && (
				<AnalyticsJourney
					key={`${personId}:${window.start}`}
					projectId={projectId}
					window={window}
					subject={{ personId }}
					onClose={() => setPersonId(undefined)}
				/>
			)}
		</div>
	);
}

export function AnalyticsVisits({
	projectId,
	window,
}: {
	projectId: string;
	window: AnalyticsWindow;
}) {
	const [offset, setOffset] = useState(0);
	const [webEventId, setWebEventId] = useState<string>();
	const visits = useProductQuery<Visits>(projectId, "visits", {
		...window,
		offset,
		limit: VISITS_PAGE_SIZE,
	});
	return (
		<div className={`space-y-6 ${SENSITIVE_ANALYTICS_CLASS}`}>
			<Card>
				<CardHeader>
					<CardTitle>Recent pageviews</CardTitle>
					<CardDescription>
						Inspect a pageview and, when cross-view correlation is enabled, the
						product events and instrumented requests that share its consented
						SDK context. Pageviews are never matched by IP or treated as
						verified people.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					{visits.isPending ? (
						<p className="text-muted-foreground text-sm">Loading pageviews…</p>
					) : visits.error ? (
						<QueryFailure
							error={visits.error}
							retry={() => {
								void visits.refetch();
							}}
						/>
					) : !visits.data?.visits.length ? (
						<p className="text-muted-foreground text-sm">
							No pageviews in this period.
						</p>
					) : (
						<ul
							aria-label="Recent pageviews"
							className="divide-border divide-y"
						>
							{visits.data.visits.map((visit) => {
								const selected = webEventId === visit.eventId;
								return (
									<li
										key={visit.eventId}
										className={`flex flex-wrap items-center gap-3 py-3 ${selected ? "bg-muted/50 -mx-3 px-3" : ""}`}
									>
										<div className="min-w-0 flex-1 basis-56">
											<p className="break-all font-medium">{visit.path}</p>
											<p className="text-muted-foreground text-xs">
												<time dateTime={visit.occurredAt}>
													{new Date(visit.occurredAt).toLocaleString()}
												</time>{" "}
												· {visit.browser} · {visit.device}
											</p>
										</div>
										<Badge variant={visit.correlated ? "secondary" : "outline"}>
											{visit.correlated ? "Linked journey" : "Anonymous"}
										</Badge>
										<Button
											size="sm"
											variant={selected ? "default" : "outline"}
											aria-pressed={selected}
											onClick={() => setWebEventId(visit.eventId)}
										>
											Inspect journey
										</Button>
									</li>
								);
							})}
						</ul>
					)}
					<Pager
						offset={offset}
						hasMore={Boolean(visits.data?.hasMore)}
						busy={visits.isFetching}
						onChange={setOffset}
						pageSize={VISITS_PAGE_SIZE}
					/>
				</CardContent>
			</Card>
			{webEventId && (
				<AnalyticsJourney
					key={`${webEventId}:${window.start}`}
					projectId={projectId}
					window={window}
					subject={{ webEventId }}
					onClose={() => setWebEventId(undefined)}
				/>
			)}
		</div>
	);
}

function AnalyticsJourney({
	projectId,
	window,
	subject,
	onClose,
}: {
	projectId: string;
	window: AnalyticsWindow;
	subject: JourneySubject;
	onClose: () => void;
}) {
	const [offset, setOffset] = useState(0);
	const journey = useProductQuery<Journey>(projectId, "journey", {
		...window,
		...subject,
		offset,
		limit: JOURNEY_PAGE_SIZE,
	});
	const items = journey.data ? journeyTimeline(journey.data) : [];
	const person = journey.data?.person;
	return (
		<Card
			ref={(node: HTMLDivElement | null) =>
				node?.scrollIntoView({ block: "nearest", behavior: "smooth" })
			}
		>
			<CardHeader className="flex flex-row items-start justify-between gap-3">
				<div className="min-w-0 space-y-1.5">
					<CardTitle>Activity</CardTitle>
					<CardDescription>
						Product events, linked Web pageviews and request metadata, newest
						first within each page.
					</CardDescription>
				</div>
				<Button
					size="sm"
					variant="ghost"
					aria-label="Close activity"
					onClick={onClose}
				>
					<X className="h-4 w-4" />
				</Button>
			</CardHeader>
			<CardContent className="space-y-4">
				{person && "personId" in subject && (
					<PersonErasure
						projectId={projectId}
						personId={subject.personId}
						distinctId={person.distinctId}
						onErased={onClose}
					/>
				)}
				{person && (
					<dl className="border-border grid gap-3 rounded-lg border p-3 text-sm sm:grid-cols-4">
						<IdentityField label="User ID" value={person.distinctId} />
						<IdentityField label="Email" value={person.email ?? "—"} />
						<IdentityField
							label="Organization"
							value={person.organizationId ?? "—"}
						/>
						<div className="space-y-1">
							<dt className="text-muted-foreground text-xs">Identity</dt>
							<dd>
								<Badge
									variant="outline"
									title={personAssertionDescription(person.assertion)}
								>
									{personAssertionLabel(person.assertion)}
								</Badge>
							</dd>
						</div>
					</dl>
				)}
				{person && (
					<p className="text-muted-foreground text-xs">
						{personAssertionDescription(person.assertion)}
					</p>
				)}
				{journey.isPending ? (
					<p className="text-muted-foreground text-sm">Loading activity…</p>
				) : journey.error ? (
					<QueryFailure
						error={journey.error}
						retry={() => {
							void journey.refetch();
						}}
					/>
				) : (
					<>
						{!journey.data?.correlated && (
							<p className="text-muted-foreground border-border rounded-lg border border-dashed p-3 text-sm">
								{"webEventId" in subject
									? "This pageview has no linked product context, so only the pageview is shown."
									: "Enable cross-view correlation and call identify() after sign-in to link Web pageviews and instrumented requests. Explicit opt-outs are respected."}{" "}
								<Link href={SETTINGS_HREF} className="text-primary">
									Correlation settings
								</Link>
							</p>
						)}
						{!items.length ? (
							<p className="text-muted-foreground text-sm">
								No activity in the selected period.
							</p>
						) : (
							<ol aria-label="Activity timeline">
								{items.map((item) => (
									<JourneyEntry key={item.id} item={item} />
								))}
							</ol>
						)}
					</>
				)}
				<div className="flex flex-wrap items-center justify-between gap-3">
					<p className="text-muted-foreground max-w-xl text-xs">
						Each page holds up to {JOURNEY_PAGE_SIZE} entries per source, so
						pages are not one continuous history. Nothing is backfilled beyond
						the pageview open when journey linking started; untagged requests,
						initial document loads and other devices are never inferred.
					</p>
					<Pager
						offset={offset}
						hasMore={Boolean(journey.data?.hasMore)}
						busy={journey.isFetching}
						onChange={setOffset}
						pageSize={JOURNEY_PAGE_SIZE}
					/>
				</div>
			</CardContent>
		</Card>
	);
}

const KIND_DOT: Record<JourneyItem["kind"], string> = {
	product: "bg-primary",
	web: "bg-sky-500",
	request: "bg-muted-foreground",
};

const TONE_CLASS: Record<JourneyItem["tone"], string> = {
	default: "",
	warning: "border-amber-500/40 text-amber-700 dark:text-amber-400",
	error: "border-destructive/40 text-destructive",
};

function JourneyEntry({ item }: { item: JourneyItem }) {
	return (
		<li className="border-border relative border-l pb-5 pl-5 last:pb-0">
			<span
				aria-hidden
				className={`absolute top-1.5 -left-[5px] h-2.5 w-2.5 rounded-full ${KIND_DOT[item.kind]}`}
			/>
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant="secondary">{JOURNEY_KIND_LABELS[item.kind]}</Badge>
				<Badge
					variant="outline"
					className={`${TONE_CLASS[item.tone]} max-w-full truncate`}
				>
					{item.label}
				</Badge>
				<time
					className="text-muted-foreground text-xs"
					dateTime={item.at ?? undefined}
				>
					{item.at ? new Date(item.at).toLocaleString() : "Unknown time"}
				</time>
			</div>
			<p className="mt-1.5 break-all font-medium">{item.title}</p>
			{item.details.length > 0 && (
				<details className="mt-1 text-sm">
					<summary className="text-muted-foreground cursor-pointer text-xs">
						Details
					</summary>
					<dl className="bg-muted mt-2 grid gap-x-4 gap-y-1 rounded-md p-3 font-mono text-xs sm:grid-cols-[minmax(8rem,auto)_1fr]">
						{item.details.map(([key, value], index) => (
							<div key={`${key}:${index}`} className="contents">
								<dt className="text-muted-foreground break-all">{key}</dt>
								<dd className="mb-1 break-all sm:mb-0">{value}</dd>
							</div>
						))}
					</dl>
				</details>
			)}
		</li>
	);
}

function PersonErasure({
	projectId,
	personId,
	distinctId,
	onErased,
}: {
	projectId: string;
	personId: string;
	distinctId: string;
	onErased: () => void;
}) {
	const { selectedOrganization } = useDashboardContext();
	const erase = useProductMutation<
		{
			success: boolean;
			deletedEvents: number;
			unlinkedPageviews: number;
			unlinkedRequests: number;
		},
		{ confirmation: "DELETE" }
	>(projectId, `people/${encodeURIComponent(personId)}`, "DELETE");
	if (!canManageOrganization(selectedOrganization?.userRole)) {
		return null;
	}
	return (
		<div className="border-border flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed p-3 text-xs">
			<p className="text-muted-foreground max-w-xl">
				Handle a deletion request: erase this profile and its identified product
				events, and unlink its pageviews and requests. Aggregate Traffic and Web
				counts are not changed.
			</p>
			<DestructiveConfirmation
				title={`Erase ${distinctId}?`}
				description="The profile and its identified product events are permanently deleted, and linked pageviews and requests are unlinked. This cannot be undone."
				trigger="Erase person"
				pending={erase.isPending}
				error={erase.error?.message}
				onConfirm={(done) =>
					erase.mutate(
						{ confirmation: "DELETE" },
						{
							onSuccess: () => {
								done();
								onErased();
							},
						},
					)
				}
			/>
		</div>
	);
}

function IdentityField({ label, value }: { label: string; value: string }) {
	return (
		<div className="min-w-0 space-y-1">
			<dt className="text-muted-foreground text-xs">{label}</dt>
			<dd className="break-all font-medium">{value}</dd>
		</div>
	);
}

function IdentityPrivacyNote() {
	return (
		<div className="border-border flex gap-3 rounded-lg border p-3 text-xs">
			<ShieldCheck className="text-muted-foreground mt-0.5 h-4 w-4 shrink-0" />
			<div className="text-muted-foreground space-y-1">
				<p>
					<span className="text-foreground font-medium">Exact match only.</span>{" "}
					User IDs, emails and organization IDs are encrypted at rest; partial
					or fuzzy search is not possible. Profiles expire with your configured
					retention.
				</p>
				<p>
					Browser- and server-asserted identities are labels your app sends with
					identify(); they are not authentication. Verified Ploy Auth actors are
					shown separately on events. Organization IDs group people but never
					merge their identities. Owners and admins can erase a person from
					their activity view.
				</p>
			</div>
		</div>
	);
}

function Pager({
	offset,
	hasMore,
	busy,
	pageSize,
	onChange,
}: {
	offset: number;
	hasMore: boolean;
	busy: boolean;
	pageSize: number;
	onChange: (offset: number) => void;
}) {
	if (!offset && !hasMore) {
		return null;
	}
	return (
		<div className="flex justify-end gap-2">
			<Button
				variant="outline"
				size="sm"
				disabled={!offset || busy}
				onClick={() => onChange(Math.max(0, offset - pageSize))}
			>
				Previous
			</Button>
			<Button
				variant="outline"
				size="sm"
				disabled={!hasMore || busy}
				onClick={() => onChange(offset + pageSize)}
			>
				Next
			</Button>
		</div>
	);
}

function QueryFailure({ error, retry }: { error: Error; retry: () => void }) {
	return (
		<div role="alert" className="space-y-2">
			<p className="text-destructive text-sm">{error.message}</p>
			<Button size="sm" variant="outline" onClick={retry}>
				Try again
			</Button>
		</div>
	);
}
