"use client";

import { formatDistanceToNowStrict } from "date-fns";

import { Badge, cn } from "@meetploy/storybook";

import type { ErrorIssue } from "./error-issues";

export function relativeTime(timestamp: string): string {
	return formatDistanceToNowStrict(new Date(timestamp), { addSuffix: true });
}

/** Occurrences over the time range, one bar per slice. */
export function IssueSparkline({
	histogram,
	className,
}: {
	histogram: number[];
	className?: string;
}) {
	const max = Math.max(...histogram, 1);
	return (
		<div
			className={cn("flex h-6 items-end gap-px", className)}
			aria-hidden="true"
		>
			{histogram.map((count, index) => (
				<div
					key={index}
					className={cn(
						"flex-1 rounded-[1px]",
						count > 0 ? "bg-red-500/70" : "bg-muted",
					)}
					style={{ height: `${Math.max((count / max) * 100, 6)}%` }}
				/>
			))}
		</div>
	);
}

export function IssueBadges({ issue }: { issue: ErrorIssue }) {
	return (
		<>
			{issue.mechanism === "uncaught" ? (
				<Badge variant="destructive">Unhandled</Badge>
			) : (
				<Badge variant="secondary">Logged</Badge>
			)}
			{issue.nonErrorThrown && (
				<Badge variant="outline" className="text-amber-600 dark:text-amber-400">
					Non-Error thrown
				</Badge>
			)}
		</>
	);
}
