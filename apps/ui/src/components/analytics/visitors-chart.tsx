"use client";

import { Info } from "lucide-react";

import {
	AnalyticsChart,
	type AnalyticsChartProps,
} from "@/components/analytics";

import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@meetploy/storybook";

export function VisitorsChart({
	data,
	isLoading,
}: Pick<AnalyticsChartProps, "data" | "isLoading">) {
	return (
		<div className="relative">
			<AnalyticsChart
				title="Visitors Over Time"
				data={data}
				isLoading={isLoading}
				color="var(--color-chart-2)"
			/>
			<TooltipProvider>
				<Tooltip>
					<TooltipTrigger
						render={
							<button
								type="button"
								aria-label="How visitors are counted"
								className="text-muted-foreground hover:text-foreground absolute top-4 right-6 rounded p-1"
							/>
						}
					>
						<Info className="h-4 w-4" />
					</TooltipTrigger>
					<TooltipContent>
						Each visitor counts once per site per UTC day, in the hour of their
						first pageview. Identified without cookies by a daily-rotating hash
						of IP and user agent; bots and non-page requests are excluded.
					</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		</div>
	);
}
