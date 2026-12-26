"use client";

import { ExternalLink, Info } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import {
	Button,
	cn,
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@meetploy/storybook";

import { IssueBadges, IssueSparkline, relativeTime } from "./error-issue-parts";
import {
	issueSubtitle,
	issueTitle,
	runtimeLogsHref,
	type ErrorIssue,
} from "./error-issues";

type StackFrame = ErrorIssue["frames"][number];

function frameLocation(frame: StackFrame): string {
	const parts = [frame.file ?? "<unknown>"];
	if (frame.line !== null) {
		parts.push(String(frame.line));
	}
	if (frame.column !== null) {
		parts.push(String(frame.column));
	}
	return parts.join(":");
}

function StackTrace({ frames }: { frames: StackFrame[] }) {
	const [showAll, setShowAll] = useState(false);
	const runtimeFrames = frames.filter((frame) => !frame.inApp).length;
	const visible = showAll ? frames : frames.filter((frame) => frame.inApp);
	const shown = visible.length > 0 ? visible : frames;

	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between">
				<h3 className="text-sm font-medium">Stack trace</h3>
				{runtimeFrames > 0 && shown !== frames && (
					<Button
						variant="ghost"
						size="sm"
						className="h-7 text-xs"
						onClick={() => setShowAll(true)}
					>
						Show {runtimeFrames} runtime{" "}
						{runtimeFrames === 1 ? "frame" : "frames"}
					</Button>
				)}
				{showAll && (
					<Button
						variant="ghost"
						size="sm"
						className="h-7 text-xs"
						onClick={() => setShowAll(false)}
					>
						Only app frames
					</Button>
				)}
			</div>
			<ol className="divide-y overflow-hidden rounded-md border font-mono text-xs">
				{shown.map((frame, index) => (
					<li
						key={index}
						className={cn(
							"flex items-baseline gap-2 px-3 py-2",
							frame.inApp
								? "bg-background"
								: "bg-muted/40 text-muted-foreground",
						)}
					>
						<span className="text-muted-foreground w-4 shrink-0 text-right">
							{index + 1}
						</span>
						<span className="min-w-0 break-all">
							<span className={cn(frame.inApp && "font-semibold")}>
								{frame.function ?? "<anonymous>"}
							</span>
							<span className="text-muted-foreground"> at </span>
							<span>{frameLocation(frame)}</span>
						</span>
						{frame.inApp && (
							<span className="ml-auto shrink-0 rounded bg-red-500/10 px-1.5 py-0.5 text-[10px] text-red-600 uppercase dark:text-red-400">
								app
							</span>
						)}
					</li>
				))}
			</ol>
		</div>
	);
}

function Stat({ label, value }: { label: string; value: string }) {
	return (
		<div className="space-y-0.5">
			<div className="text-muted-foreground text-xs">{label}</div>
			<div className="text-sm font-medium">{value}</div>
		</div>
	);
}

export function ErrorIssueSheet({
	issue,
	logsPath,
	onClose,
}: {
	issue: ErrorIssue | null;
	logsPath: string;
	onClose: () => void;
}) {
	return (
		<Sheet
			open={issue !== null}
			onOpenChange={(open) => {
				if (!open) {
					onClose();
				}
			}}
		>
			<SheetContent className="w-full overflow-y-auto sm:max-w-2xl data-[side=right]:sm:max-w-2xl">
				{issue && <IssueDetail issue={issue} logsPath={logsPath} />}
			</SheetContent>
		</Sheet>
	);
}

function IssueDetail({
	issue,
	logsPath,
}: {
	issue: ErrorIssue;
	logsPath: string;
}) {
	const subtitle = issueSubtitle(issue);
	return (
		<>
			<SheetHeader className="space-y-2 border-b pr-12">
				<div className="flex flex-wrap items-center gap-2">
					<IssueBadges issue={issue} />
				</div>
				<SheetTitle className="break-words text-lg tracking-normal normal-case">
					{issueTitle(issue)}
				</SheetTitle>
				{subtitle && (
					<SheetDescription className="break-words text-sm">
						{subtitle}
					</SheetDescription>
				)}
				{issue.culprit && (
					<p className="text-muted-foreground font-mono text-xs">
						{issue.culprit}
					</p>
				)}
			</SheetHeader>

			<div className="space-y-6 p-4">
				<div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
					<Stat label="Events" value={issue.count.toLocaleString()} />
					<Stat
						label="Earliest in period"
						value={relativeTime(issue.firstSeen)}
					/>
					<Stat label="Last seen" value={relativeTime(issue.lastSeen)} />
					<Stat
						label="Deployments"
						value={issue.deploymentIds.length.toLocaleString()}
					/>
				</div>

				<IssueSparkline histogram={issue.histogram} className="h-12" />

				{issue.context && (
					<div className="space-y-1">
						<h3 className="text-sm font-medium">Logged with</h3>
						<p className="bg-muted rounded-md px-3 py-2 font-mono text-xs">
							{issue.context}
						</p>
					</div>
				)}

				{issue.nonErrorThrown && (
					<div className="flex gap-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
						<Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
						<p>
							The code threw a value that is not an Error (
							<code className="font-mono text-xs">{issue.value}</code>), so the
							runtime recorded no stack trace. Throw{" "}
							<code className="font-mono text-xs">new Error(…)</code> to see
							where it comes from.
						</p>
					</div>
				)}

				{issue.frames.length > 0 && <StackTrace frames={issue.frames} />}

				{issue.paths.length > 0 && (
					<div className="space-y-2">
						<h3 className="text-sm font-medium">
							Paths
							{issue.pathCount > issue.paths.length && (
								<span className="text-muted-foreground font-normal">
									{" "}
									· top {issue.paths.length} of{" "}
									{issue.pathCount.toLocaleString()}
								</span>
							)}
						</h3>
						<ul className="divide-y rounded-md border text-xs">
							{issue.paths.map((path) => (
								<li
									key={path.path}
									className="flex items-center justify-between gap-4 px-3 py-2"
								>
									<span className="truncate font-mono">{path.path}</span>
									<span className="text-muted-foreground tabular-nums">
										{path.count.toLocaleString()}
									</span>
								</li>
							))}
						</ul>
					</div>
				)}

				<div className="space-y-2">
					<h3 className="text-sm font-medium">Latest events</h3>
					<ul className="divide-y rounded-md border text-xs">
						{issue.events.map((event) => (
							<li key={event.id} className="flex items-center gap-3 px-3 py-2">
								<span className="text-muted-foreground w-28 shrink-0 whitespace-nowrap">
									{new Date(event.timestamp).toLocaleString([], {
										month: "short",
										day: "numeric",
										hour: "2-digit",
										minute: "2-digit",
										second: "2-digit",
									})}
								</span>
								<span className="min-w-0 flex-1 truncate">
									<span className="font-mono">{event.path}</span>
									{event.value !== issue.value && (
										<span className="text-muted-foreground">
											{" "}
											— {event.value}
										</span>
									)}
								</span>
								<Link
									href={runtimeLogsHref(logsPath, event)}
									className="text-muted-foreground hover:text-foreground flex shrink-0 items-center gap-1"
								>
									Logs
									<ExternalLink className="h-3 w-3" />
								</Link>
							</li>
						))}
					</ul>
				</div>
			</div>
		</>
	);
}
