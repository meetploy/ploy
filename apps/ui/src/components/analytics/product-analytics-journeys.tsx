"use client";

import { Filter, GitFork, Plus, Repeat, X } from "lucide-react";
import { useState } from "react";

import {
	useProductMutation,
	type AnalyticsWindow,
	type EventSchema,
} from "@/lib/product-analytics";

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

import type { FunnelResult, RetentionResult } from "@meetploy/analytics/engine";

interface QueryWindow {
	from: string;
	to: string;
}
interface Selector {
	name: string;
}

export function ProductJourneyView({
	projectId,
	window,
	catalog,
	view,
}: {
	projectId: string;
	window: AnalyticsWindow;
	catalog: EventSchema[];
	view: "funnels" | "retention";
}) {
	if (catalog.length === 0) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>
						{view === "funnels" ? "Conversion funnels" : "Retention cohorts"}
					</CardTitle>
					<CardDescription>
						Register your event schemas in Settings before building a query.
						Event names come from your project, never predefined application
						events.
					</CardDescription>
				</CardHeader>
			</Card>
		);
	}
	return view === "funnels" ? (
		<FunnelBuilder projectId={projectId} window={window} catalog={catalog} />
	) : (
		<RetentionBuilder projectId={projectId} window={window} catalog={catalog} />
	);
}

function EventSelect({
	id,
	value,
	onChange,
	catalog,
	label,
}: {
	id: string;
	value: string;
	onChange: (value: string) => void;
	catalog: EventSchema[];
	label: string;
}) {
	return (
		<div className="min-w-0 flex-1 space-y-2">
			<Label htmlFor={id}>{label}</Label>
			<select
				id={id}
				value={value}
				onChange={(event) => onChange(event.target.value)}
				className="border-input bg-background h-10 w-full min-w-0 rounded-md border px-3 text-sm"
			>
				<option value="" disabled>
					Select an event
				</option>
				{Array.from(new Set(catalog.map((event) => event.name))).map((name) => (
					<option key={name} value={name}>
						{name}
					</option>
				))}
			</select>
		</div>
	);
}

function QueryFailure({ error }: { error: Error | null }) {
	return error ? (
		<p role="alert" className="text-destructive rounded-lg border p-4 text-sm">
			{error.message} Exact queries require complete retained history; try a
			narrower time window.
		</p>
	) : null;
}

function FunnelBuilder({
	projectId,
	window,
	catalog,
}: {
	projectId: string;
	window: AnalyticsWindow;
	catalog: EventSchema[];
}) {
	const [steps, setSteps] = useState<string[]>(["", ""]);
	const [conversionHours, setConversionHours] = useState(1);
	const result = useProductMutation<
		FunnelResult,
		QueryWindow & { steps: Selector[]; conversionWindowMs: number }
	>(projectId, "query/funnel", "POST");
	return (
		<div className="space-y-6">
			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<GitFork className="h-5 w-5" /> Conversion funnel
					</CardTitle>
					<CardDescription>
						Measure ordered event completion by pseudonymous actor within a
						bounded conversion window. Every step uses its own timestamp, and
						actors count once.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-5">
					<div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
						{steps.map((step, index) => (
							<div key={index} className="flex items-end gap-2">
								<EventSelect
									id={`funnel-step-${String(index)}`}
									label={`Step ${String(index + 1)}`}
									value={step}
									catalog={catalog}
									onChange={(name) => {
										setSteps(
											steps.map((current, i) => (i === index ? name : current)),
										);
										result.reset();
									}}
								/>
								{steps.length > 2 && (
									<Button
										variant="ghost"
										size="icon"
										aria-label={`Remove step ${String(index + 1)}`}
										onClick={() => {
											setSteps(steps.filter((_, i) => i !== index));
											result.reset();
										}}
									>
										<X className="h-4 w-4" />
									</Button>
								)}
							</div>
						))}
					</div>
					<div className="flex flex-wrap items-end gap-4">
						<Button
							variant="outline"
							size="sm"
							disabled={steps.length >= 8}
							onClick={() => {
								setSteps([...steps, ""]);
								result.reset();
							}}
						>
							<Plus className="mr-2 h-4 w-4" />
							Add step
						</Button>
						<div className="space-y-2">
							<Label htmlFor="conversion-hours">
								Conversion window · hours
							</Label>
							<Input
								id="conversion-hours"
								className="w-36"
								type="number"
								min={1}
								max={168}
								value={conversionHours}
								onChange={(event) => {
									setConversionHours(Number(event.target.value));
									result.reset();
								}}
							/>
						</div>
						<Button
							disabled={
								steps.some((step) => !step) ||
								conversionHours < 1 ||
								conversionHours > 168 ||
								new Date(window.end).getTime() - conversionHours * 3600000 <=
									new Date(window.start).getTime() ||
								result.isPending
							}
							onClick={() =>
								result.mutate({
									from: window.start,
									to: new Date(
										new Date(window.end).getTime() - conversionHours * 3600000,
									).toISOString(),
									steps: steps.map((name) => ({ name })),
									conversionWindowMs: conversionHours * 3600000,
								})
							}
						>
							{result.isPending ? "Calculating…" : "Calculate funnel"}
						</Button>
					</div>
					<p className="text-muted-foreground text-xs">
						UTC · {window.start.slice(0, 10)} – {window.end.slice(0, 10)} ·
						Exact retained events, no sampling. Recent entrants are excluded
						until their full conversion window has elapsed. Select a conversion
						window shorter than this period.
					</p>
				</CardContent>
			</Card>
			<QueryFailure error={result.error} />
			{result.data && (
				<Card>
					<CardHeader>
						<div className="flex items-center justify-between">
							<CardTitle>Funnel conversion</CardTitle>
							<Badge variant="outline">Exact</Badge>
						</div>
						<CardDescription>
							{result.data.actors.toLocaleString()} pseudonymous actors entered
							step 1. Conversion is relative to this first-step denominator.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-5">
						{result.data.steps.map((step, index) => (
							<div key={`${String(index)}-${step.name}`} className="space-y-2">
								<div className="flex flex-wrap items-center justify-between gap-2 text-sm">
									<span>
										<span className="text-muted-foreground mr-2">
											{String(index + 1).padStart(2, "0")}
										</span>
										{step.name}
									</span>
									<span className="tabular-nums">
										<strong>{step.actors.toLocaleString()}</strong> actors{" "}
										<span className="text-muted-foreground ml-2">
											{(step.conversionRate * 100).toFixed(1)}%
										</span>
									</span>
								</div>
								<div className="bg-muted h-9 overflow-hidden rounded">
									<div
										className="bg-primary/80 h-full rounded"
										style={{
											width: `${String(Math.max(0, Math.min(100, step.conversionRate * 100)))}%`,
										}}
									/>
								</div>
							</div>
						))}
					</CardContent>
				</Card>
			)}
		</div>
	);
}

function RetentionBuilder({
	projectId,
	window,
	catalog,
}: {
	projectId: string;
	window: AnalyticsWindow;
	catalog: EventSchema[];
}) {
	const [entry, setEntry] = useState("");
	const [returning, setReturning] = useState("");
	const [interval, setInterval] = useState<"day" | "week" | "month">("day");
	const [periods, setPeriods] = useState(7);
	const result = useProductMutation<
		RetentionResult,
		QueryWindow & {
			entry: Selector;
			returning: Selector;
			interval: "day" | "week" | "month";
			periods: number;
		}
	>(projectId, "query/retention", "POST");
	return (
		<div className="space-y-6">
			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Repeat className="h-5 w-5" /> Retention cohorts
					</CardTitle>
					<CardDescription>
						Group pseudonymous actors by their first entry event in the selected
						window, then measure a return event in subsequent UTC calendar
						periods.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-5">
					<div className="grid gap-4 sm:grid-cols-2">
						<EventSelect
							id="retention-entry"
							label="Entry event"
							value={entry}
							catalog={catalog}
							onChange={(value) => {
								setEntry(value);
								result.reset();
							}}
						/>
						<EventSelect
							id="retention-return"
							label="Return event"
							value={returning}
							catalog={catalog}
							onChange={(value) => {
								setReturning(value);
								result.reset();
							}}
						/>
					</div>
					<div className="flex flex-wrap items-end gap-4">
						<div className="space-y-2">
							<Label htmlFor="retention-interval">Calendar interval</Label>
							<select
								id="retention-interval"
								value={interval}
								className="border-input bg-background h-10 rounded-md border px-3 text-sm"
								onChange={(event) => {
									setInterval(
										event.target.value === "week"
											? "week"
											: event.target.value === "month"
												? "month"
												: "day",
									);
									result.reset();
								}}
							>
								<option value="day">Day</option>
								<option value="week">Week</option>
								<option value="month">Month</option>
							</select>
						</div>
						<div className="space-y-2">
							<Label htmlFor="retention-periods">Periods</Label>
							<Input
								id="retention-periods"
								className="w-24"
								type="number"
								min={1}
								max={12}
								value={periods}
								onChange={(event) => {
									setPeriods(Number(event.target.value));
									result.reset();
								}}
							/>
						</div>
						<Button
							disabled={
								!entry ||
								!returning ||
								periods < 1 ||
								periods > 12 ||
								result.isPending
							}
							onClick={() =>
								result.mutate({
									from: window.start,
									to: window.end,
									entry: { name: entry },
									returning: { name: returning },
									interval,
									periods,
								})
							}
						>
							{result.isPending ? "Calculating…" : "Calculate retention"}
						</Button>
					</div>
					<p className="text-muted-foreground text-xs">
						Exact retained history · UTC calendar boundaries · Incomplete
						observation periods remain unmeasured, not zero.
					</p>
				</CardContent>
			</Card>
			<QueryFailure error={result.error} />
			{result.data && (
				<Card>
					<CardHeader>
						<div className="flex items-center justify-between">
							<CardTitle>Retention matrix</CardTitle>
							<Badge variant="outline">UTC · Exact</Badge>
						</div>
						<CardDescription>
							Each percentage uses that cohort’s original size. A dash means the
							calendar period has not completed.
						</CardDescription>
					</CardHeader>
					<CardContent>
						{result.data.cohorts.length === 0 ? (
							<p className="text-muted-foreground py-8 text-center text-sm">
								No entry events in the selected window.
							</p>
						) : (
							<div className="overflow-x-auto">
								<table className="w-full text-left text-xs">
									<thead className="text-muted-foreground">
										<tr>
											<th className="whitespace-nowrap p-3 font-medium">
												Cohort · UTC
											</th>
											<th className="p-3 font-medium">Actors</th>
											{result.data.cohorts[0]?.periods.map((period) => (
												<th
													key={period.period}
													className="whitespace-nowrap p-3 text-center font-medium"
												>
													{result.data.interval} {period.period}
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{result.data.cohorts.map((cohort) => (
											<tr key={cohort.date}>
												<th className="whitespace-nowrap p-3 font-medium">
													{cohort.date.slice(0, 10)}
												</th>
												<td className="p-3 tabular-nums">
													{cohort.size.toLocaleString()}
												</td>
												{cohort.periods.map((period) => (
													<td
														key={period.period}
														className="border-background border-2 p-3 text-center"
														style={{
															backgroundColor:
																period.rate === null
																	? "var(--muted)"
																	: `color-mix(in oklab, var(--primary) ${String(10 + period.rate * 55)}%, transparent)`,
														}}
														title={
															period.actors === null
																? "Observation period incomplete"
																: `${String(period.actors)} of ${String(cohort.size)} actors`
														}
													>
														<span className="font-medium tabular-nums">
															{period.rate === null
																? "—"
																: `${String(Math.round(period.rate * 100))}%`}
														</span>
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
						)}
					</CardContent>
				</Card>
			)}
		</div>
	);
}

export function ProductCohortView({
	projectId,
	window,
	catalog,
}: {
	projectId: string;
	window: AnalyticsWindow;
	catalog: EventSchema[];
}) {
	const [name, setName] = useState("");
	const [minCount, setMinCount] = useState(1);
	const result = useProductMutation<
		{ actors: number; actorIds: string[]; exact: true },
		QueryWindow & {
			definition: { op: "event"; event: Selector; minCount: number };
		}
	>(projectId, "query/cohort", "POST");
	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2">
					<Filter className="h-5 w-5" /> Behavioral cohort
				</CardTitle>
				<CardDescription>
					Find pseudonymous actors who performed a registered event at least a
					specified number of times in this window.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-5">
				<div className="flex flex-wrap items-end gap-4">
					<EventSelect
						id="cohort-event"
						label="Performed event"
						value={name}
						catalog={catalog}
						onChange={(value) => {
							setName(value);
							result.reset();
						}}
					/>
					<div className="space-y-2">
						<Label htmlFor="cohort-minimum">Minimum count</Label>
						<Input
							id="cohort-minimum"
							className="w-28"
							min={1}
							max={10000}
							type="number"
							value={minCount}
							onChange={(event) => {
								setMinCount(Number(event.target.value));
								result.reset();
							}}
						/>
					</div>
					<Button
						disabled={!name || minCount < 1 || result.isPending}
						onClick={() =>
							result.mutate({
								from: window.start,
								to: window.end,
								definition: { op: "event", event: { name }, minCount },
							})
						}
					>
						{result.isPending ? "Calculating…" : "Calculate cohort"}
					</Button>
				</div>
				<QueryFailure error={result.error} />
				{result.data && (
					<div className="bg-muted rounded-lg p-5">
						<p className="text-3xl font-semibold tabular-nums">
							{result.data.actors.toLocaleString()}
						</p>
						<p className="text-muted-foreground mt-1 text-sm">
							Pseudonymous actors match this behavioral cohort. This is not a
							customer identity list.
						</p>
					</div>
				)}
			</CardContent>
		</Card>
	);
}
