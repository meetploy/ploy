"use client";

import { REQUEST_FAILURE_CAUSES } from "@meetploy/shared";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Skeleton,
} from "@meetploy/storybook";

import { FAILURE_CAUSES } from "./failure-causes";

import type { RequestFailureCause } from "@meetploy/shared";
import type { ReactNode } from "react";

export function FailureCauseBreakdown({
	causes,
	isLoading,
	cpuLimitNote,
}: {
	causes: Record<RequestFailureCause, number | null> | undefined;
	isLoading: boolean;
	cpuLimitNote: ReactNode;
}) {
	const total = causes
		? REQUEST_FAILURE_CAUSES.reduce(
				(sum, cause) => sum + (causes[cause] ?? 0),
				0,
			)
		: 0;

	return (
		<Card className="py-4">
			<CardHeader>
				<CardTitle className="text-sm font-medium">Failures by cause</CardTitle>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<Skeleton className="h-[240px] w-full" />
				) : (
					<ul className="space-y-3">
						{REQUEST_FAILURE_CAUSES.map((cause) => {
							const count = causes?.[cause] ?? 0;
							const share = total > 0 ? count / total : 0;
							const info = FAILURE_CAUSES[cause];
							return (
								<li key={cause} className="space-y-1">
									<div className="flex items-baseline justify-between gap-4 text-sm">
										<span className="flex items-center gap-2 font-medium">
											<span
												className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
												style={{ backgroundColor: info.color }}
											/>
											{info.label}
										</span>
										<span className="tabular-nums">
											{causes?.[cause] === null
												? "Off"
												: count.toLocaleString()}
											<span className="text-muted-foreground ml-2 inline-block w-12 text-right">
												{(share * 100).toFixed(1)}%
											</span>
										</span>
									</div>
									<div className="bg-muted h-1.5 overflow-hidden rounded-full">
										<div
											className="h-full rounded-full"
											style={{
												width: `${share * 100}%`,
												backgroundColor: info.color,
											}}
										/>
									</div>
									<p className="text-muted-foreground text-xs">
										{info.description}
										{cause === "cpuLimit" && <> · {cpuLimitNote}</>}
									</p>
								</li>
							);
						})}
					</ul>
				)}
			</CardContent>
		</Card>
	);
}
