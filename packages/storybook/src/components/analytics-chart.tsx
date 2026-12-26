"use client";

import {
	CartesianGrid,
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

export interface ChartDataPoint {
	timestamp: string;
	value: number;
}

export interface AnalyticsChartProps {
	title: string;
	data: ChartDataPoint[];
	isLoading?: boolean;
	/** Shown instead of the chart when this metric is not measured. */
	unavailable?: string;
	color?: string;
	formatValue?: (value: number) => string;
	formatXAxis?: (value: string) => string;
	className?: string;
}

export function AnalyticsChart({
	title,
	data,
	isLoading,
	unavailable,
	color = "var(--color-chart-1)",
	formatValue = (v) => v.toLocaleString(),
	formatXAxis = (v) => {
		const date = new Date(v);
		return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	},
	className,
}: AnalyticsChartProps) {
	if (isLoading) {
		return (
			<Card className={cn("py-4", className)}>
				<CardHeader>
					<CardTitle className="text-sm font-medium">{title}</CardTitle>
				</CardHeader>
				<CardContent>
					<Skeleton className="h-[200px] w-full" />
				</CardContent>
			</Card>
		);
	}

	return (
		<Card className={cn("py-4", className)}>
			<CardHeader>
				<CardTitle className="text-sm font-medium">{title}</CardTitle>
			</CardHeader>
			<CardContent>
				{unavailable ? (
					<p className="text-muted-foreground flex h-[200px] items-center justify-center text-sm">
						{unavailable}
					</p>
				) : (
					<ResponsiveContainer width="100%" height={200}>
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
								formatter={(value: number) => [formatValue(value), title]}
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
							<Line
								type="linear"
								dataKey="value"
								stroke={color}
								strokeWidth={2}
								dot={false}
							/>
						</LineChart>
					</ResponsiveContainer>
				)}
			</CardContent>
		</Card>
	);
}
