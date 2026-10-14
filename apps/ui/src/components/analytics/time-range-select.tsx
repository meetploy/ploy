"use client";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@meetploy/storybook";

export const ANALYTICS_TIME_RANGES = ["6h", "24h", "7d", "30d"] as const;

export type AnalyticsTimeRange = (typeof ANALYTICS_TIME_RANGES)[number];

const LABELS: Record<AnalyticsTimeRange, string> = {
	"6h": "Last 6 hours",
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
	"30d": "Last 30 days",
};

export function AnalyticsTimeRangeSelect({
	value,
	onChange,
}: {
	value: AnalyticsTimeRange;
	onChange: (value: AnalyticsTimeRange) => void;
}) {
	return (
		<Select
			value={value}
			onValueChange={(next) => {
				const range = ANALYTICS_TIME_RANGES.find((r) => r === next);
				if (range) {
					onChange(range);
				}
			}}
		>
			<SelectTrigger className="w-[140px]">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{ANALYTICS_TIME_RANGES.map((range) => (
					<SelectItem key={range} value={range}>
						{LABELS[range]}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
