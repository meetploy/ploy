"use client";

import { Bug, MessageSquareWarning } from "lucide-react";
import { useMemo, useState } from "react";

import {
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	cn,
	Skeleton,
} from "@meetploy/storybook";

import { IssueBadges, IssueSparkline, relativeTime } from "./error-issue-parts";
import { ErrorIssueSheet } from "./error-issue-sheet";
import {
	issueSubtitle,
	issueTitle,
	type ErrorIssue,
	type ErrorIssueFilter,
	type ErrorIssueSort,
} from "./error-issues";

const FILTERS: { value: ErrorIssueFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "uncaught", label: "Unhandled" },
	{ value: "console", label: "Logged" },
];

const SORTS: { value: ErrorIssueSort; label: string }[] = [
	{ value: "lastSeen", label: "Last seen" },
	{ value: "count", label: "Events" },
];

function IssueRow({
	issue,
	onSelect,
}: {
	issue: ErrorIssue;
	onSelect: () => void;
}) {
	const subtitle = issueSubtitle(issue);
	const Icon = issue.type ? Bug : MessageSquareWarning;
	return (
		<button
			type="button"
			onClick={onSelect}
			className="hover:bg-muted/50 grid w-full grid-cols-[minmax(0,1fr)_120px_72px_96px] items-center gap-4 px-4 py-3 text-left transition-colors"
		>
			<span className="block min-w-0 space-y-1">
				<span className="flex min-w-0 items-center gap-2">
					<Icon
						className={cn(
							"h-4 w-4 shrink-0",
							issue.mechanism === "uncaught"
								? "text-red-500"
								: "text-amber-500",
						)}
						aria-hidden="true"
					/>
					<span className="truncate font-semibold">{issueTitle(issue)}</span>
					{issue.culprit && (
						<span className="text-muted-foreground hidden truncate font-mono text-xs md:inline">
							{issue.culprit}
						</span>
					)}
				</span>
				{subtitle && (
					<span className="text-muted-foreground block truncate pl-6 text-sm">
						{issue.context ? `${issue.context} ` : ""}
						{subtitle}
					</span>
				)}
				<span className="text-muted-foreground flex flex-wrap items-center gap-2 pl-6 text-xs">
					<IssueBadges issue={issue} />
					{issue.paths[0] && (
						<span className="truncate font-mono">
							{issue.paths[0].path}
							{issue.pathCount > 1 &&
								` +${(issue.pathCount - 1).toLocaleString()}`}
						</span>
					)}
					<span aria-hidden="true">·</span>
					<span>earliest {relativeTime(issue.firstSeen)}</span>
				</span>
			</span>
			<IssueSparkline histogram={issue.histogram} />
			<span className="block text-right font-mono text-sm tabular-nums">
				{issue.count.toLocaleString()}
			</span>
			<span className="text-muted-foreground block text-right text-xs">
				{relativeTime(issue.lastSeen)}
			</span>
		</button>
	);
}

export function ErrorIssuesList({
	issues,
	isLoading,
	truncated,
	logsPath,
}: {
	issues: ErrorIssue[];
	isLoading: boolean;
	truncated: boolean;
	logsPath: string;
}) {
	const [filter, setFilter] = useState<ErrorIssueFilter>("all");
	const [sort, setSort] = useState<ErrorIssueSort>("lastSeen");
	const [selected, setSelected] = useState<string | null>(null);

	const visible = useMemo(() => {
		const filtered =
			filter === "all"
				? issues
				: issues.filter((issue) => issue.mechanism === filter);
		return sort === "count"
			? [...filtered].sort((a, b) => b.count - a.count)
			: filtered;
	}, [issues, filter, sort]);

	const selectedIssue =
		issues.find((issue) => issue.fingerprint === selected) ?? null;

	return (
		<Card className="gap-0 py-0">
			<CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
				<CardTitle className="text-sm font-medium">
					{isLoading
						? "Issues"
						: `${visible.length.toLocaleString()} ${visible.length === 1 ? "issue" : "issues"}`}
				</CardTitle>
				<div className="flex flex-wrap items-center gap-2">
					<div
						role="group"
						aria-label="Filter issues"
						className="flex rounded-md border p-0.5"
					>
						{FILTERS.map((option) => (
							<Button
								key={option.value}
								size="sm"
								aria-pressed={filter === option.value}
								variant={filter === option.value ? "secondary" : "ghost"}
								className="h-7 px-2.5 text-xs"
								onClick={() => setFilter(option.value)}
							>
								{option.label}
							</Button>
						))}
					</div>
					<div
						role="group"
						aria-label="Sort issues"
						className="flex rounded-md border p-0.5"
					>
						{SORTS.map((option) => (
							<Button
								key={option.value}
								size="sm"
								aria-pressed={sort === option.value}
								variant={sort === option.value ? "secondary" : "ghost"}
								className="h-7 px-2.5 text-xs"
								onClick={() => setSort(option.value)}
							>
								{option.label}
							</Button>
						))}
					</div>
				</div>
			</CardHeader>
			<CardContent className="px-0">
				<div className="text-muted-foreground grid grid-cols-[minmax(0,1fr)_120px_72px_96px] gap-4 border-b px-4 py-2 text-xs font-medium uppercase tracking-wider">
					<span>Issue</span>
					<span>Trend</span>
					<span className="text-right">Events</span>
					<span className="text-right">Last seen</span>
				</div>
				{isLoading ? (
					<div className="space-y-2 p-4">
						{Array.from({ length: 4 }, (_, index) => (
							<Skeleton key={index} className="h-14 w-full" />
						))}
					</div>
				) : visible.length === 0 ? (
					<p className="text-muted-foreground px-4 py-10 text-center text-sm">
						{issues.length === 0
							? "No errors in this period. Uncaught exceptions and console.error calls show up here, grouped by where they were thrown."
							: "No issues match this filter."}
					</p>
				) : (
					<div className="divide-y">
						{visible.map((issue) => (
							<IssueRow
								key={issue.fingerprint}
								issue={issue}
								onSelect={() => setSelected(issue.fingerprint)}
							/>
						))}
					</div>
				)}
				{truncated && (
					<p className="text-muted-foreground border-t px-4 py-2 text-xs">
						Grouped from the newest 5,000 errors in this period; older
						occurrences are not counted.
					</p>
				)}
			</CardContent>
			<ErrorIssueSheet
				issue={selectedIssue}
				logsPath={logsPath}
				onClose={() => setSelected(null)}
			/>
		</Card>
	);
}
