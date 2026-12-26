"use client";

import { ExternalLink } from "lucide-react";
import Link from "next/link";

import { OFF_FOR_PROJECT } from "@/components/request-logs/request-logs-off-notice";
import { formatMilliseconds } from "@/lib/analytics-format";

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@meetploy/storybook";

import { FAILURE_CAUSES } from "./failure-causes";

import type { paths } from "@/lib/api/v1";

type RecentFailure =
	paths["/projects/{id}/errors/recent"]["get"]["responses"]["200"]["content"]["application/json"]["failures"][number];

function logsHref(logsPath: string, failure: RecentFailure): string {
	const params = new URLSearchParams({
		source: "request",
		deployment: failure.deploymentId,
	});
	if (failure.traceId) {
		params.set("trace", failure.traceId);
	}
	params.set("live", "0");
	return `${logsPath}?${params.toString()}`;
}

export function RecentFailuresTable({
	failures,
	isLoading,
	off,
	logsPath,
}: {
	failures: RecentFailure[];
	isLoading: boolean;
	/** Single requests are not stored. */
	off: boolean;
	logsPath: string;
}) {
	return (
		<Card className="py-4">
			<CardHeader>
				<CardTitle className="text-sm font-medium">
					Recent failed requests
				</CardTitle>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<Skeleton className="h-[200px] w-full" />
				) : failures.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						{off ? OFF_FOR_PROJECT : "No failed requests in this period."}
					</p>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead>Time</TableHead>
								<TableHead>Method</TableHead>
								<TableHead>Path</TableHead>
								<TableHead>Status</TableHead>
								<TableHead>Cause</TableHead>
								<TableHead className="text-right">CPU</TableHead>
								<TableHead className="text-right">Duration</TableHead>
								<TableHead className="w-8" />
							</TableRow>
						</TableHeader>
						<TableBody>
							{failures.map((failure) => {
								const info = FAILURE_CAUSES[failure.cause];
								const href = logsHref(logsPath, failure);
								return (
									<TableRow key={failure.id}>
										<TableCell className="text-muted-foreground whitespace-nowrap text-xs">
											{new Date(failure.timestamp).toLocaleString([], {
												month: "short",
												day: "numeric",
												hour: "2-digit",
												minute: "2-digit",
												second: "2-digit",
											})}
										</TableCell>
										<TableCell className="font-mono text-xs">
											{failure.method}
										</TableCell>
										<TableCell className="max-w-[320px] truncate font-mono text-xs">
											<Link href={href} className="hover:underline">
												{failure.path}
											</Link>
										</TableCell>
										<TableCell className="font-mono text-xs">
											{failure.statusCode ?? "—"}
										</TableCell>
										<TableCell className="whitespace-nowrap text-xs">
											<span className="flex items-center gap-2">
												<span
													className="inline-block h-2 w-2 shrink-0 rounded-sm"
													style={{ backgroundColor: info.color }}
												/>
												{info.label}
											</span>
										</TableCell>
										<TableCell className="text-right font-mono text-xs tabular-nums">
											{formatMilliseconds(failure.cpuTime)}
										</TableCell>
										<TableCell className="text-right font-mono text-xs tabular-nums">
											{formatMilliseconds(failure.wallTime)}
										</TableCell>
										<TableCell>
											<Link
												href={href}
												aria-label="View in logs"
												title="View in logs"
												className="text-muted-foreground hover:text-foreground"
											>
												<ExternalLink className="h-3.5 w-3.5" />
											</Link>
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}
			</CardContent>
		</Card>
	);
}
