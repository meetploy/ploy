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

export function HourlyVisitorEstimateChart({
	data,
	isLoading,
}: Pick<AnalyticsChartProps, "data" | "isLoading">) {
	return (
		<div className="relative">
			<AnalyticsChart
				title="Hourly visitor estimates over time"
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
								aria-label="About hourly visitor estimates"
								className="text-muted-foreground hover:text-foreground absolute top-4 right-6 rounded p-1"
							/>
						}
					>
						<Info className="h-4 w-4" />
					</TooltipTrigger>
					<TooltipContent>
						The same visitor can count again in another hour or deployment.
						These are hourly deployment estimates, not distinct people across
						the selected period.
					</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		</div>
	);
}
