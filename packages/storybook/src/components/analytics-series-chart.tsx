"use client";

import {
	CartesianGrid,
	Legend,
	Line,
	LineChart,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export interface ChartSeries {
	/** Key of the series' value in each data row. */
	key: string;
	/** Legend and tooltip label. */
	label: string;
	color: string;
}

export interface SeriesDataPoint {
	timestamp: string;
	[seriesKey: string]: string | number;
}

export interface AnalyticsSeriesChartProps {
	title: string;
	series: ChartSeries[];
	data: SeriesDataPoint[];
	isLoading?: boolean;
	formatValue?: (value: number) => string;
	formatXAxis?: (value: string) => string;
	emptyMessage?: string;
	className?: string;
}

/** Line chart with one line per series, for comparing projects on one metric. */
export function AnalyticsSeriesChart({
	title,
	series,
	data,
	isLoading,
	formatValue = (v) => v.toLocaleString(),
	formatXAxis = (v) => {
		const date = new Date(v);
		return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	},
	emptyMessage = "No data available",
	className,
}: AnalyticsSeriesChartProps) {
	return (
		<Card className={cn("py-4", className)}>
			<CardHeader>
				<CardTitle className="text-sm font-medium">{title}</CardTitle>
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<Skeleton className="h-[240px] w-full" />
				) : series.length === 0 ? (
					<p className="text-muted-foreground flex h-[240px] items-center justify-center text-sm">
						{emptyMessage}
					</p>
				) : (
					<ResponsiveContainer width="100%" height={240}>
						<LineChart data={data}>
							<CartesianGrid
								strokeDasharray="3 3"
								stroke="var(--color-border)"
								vertical={false}
							/>
							<XAxis
								dataKey="timestamp"
								tickFormatter={formatXAxis}
								fontSize={12}
								stroke="var(--color-muted-foreground)"
								tickLine={false}
								axisLine={false}
							/>
							<YAxis
								tickFormatter={formatValue}
								fontSize={12}
								stroke="var(--color-muted-foreground)"
								tickLine={false}
								axisLine={false}
								width={60}
							/>
							<Tooltip
								formatter={(value: number, name: string) => [
									formatValue(value),
									name,
								]}
								labelFormatter={formatXAxis}
								contentStyle={{
									backgroundColor: "var(--color-card)",
									border: "1px solid var(--color-border)",
									borderRadius: "var(--radius)",
									fontSize: "12px",
									color: "var(--color-card-foreground)",
								}}
								labelStyle={{
									color: "var(--color-card-foreground)",
								}}
								itemStyle={{
									color: "var(--color-card-foreground)",
								}}
							/>
							<Legend
								iconType="plainline"
								wrapperStyle={{ fontSize: "12px", paddingTop: "8px" }}
							/>
							{series.map((s) => (
								<Line
									key={s.key}
									type="linear"
									dataKey={s.key}
									name={s.label}
									stroke={s.color}
									strokeWidth={2}
									dot={false}
								/>
							))}
						</LineChart>
					</ResponsiveContainer>
				)}
			</CardContent>
		</Card>
	);
}
