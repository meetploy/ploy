"use client";

import {
	Area,
	AreaChart,
	CartesianGrid,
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
	color?: string;
	formatValue?: (value: number) => string;
	formatXAxis?: (value: string) => string;
	className?: string;
}

export function AnalyticsChart({
	title,
	data,
	isLoading,
	color = "oklch(var(--color-chart-1))",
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
				<ResponsiveContainer width="100%" height={200}>
					<AreaChart data={data}>
						<defs>
							<linearGradient
								id={`gradient-${title}`}
								x1="0"
								y1="0"
								x2="0"
								y2="1"
							>
								<stop offset="5%" stopColor={color} stopOpacity={0.3} />
								<stop offset="95%" stopColor={color} stopOpacity={0} />
							</linearGradient>
						</defs>
						<CartesianGrid
							strokeDasharray="3 3"
							stroke="oklch(var(--color-border))"
							vertical={false}
						/>
						<XAxis
							dataKey="timestamp"
							tickFormatter={formatXAxis}
							fontSize={12}
							stroke="oklch(var(--color-muted-foreground))"
							tickLine={false}
							axisLine={false}
						/>
						<YAxis
							tickFormatter={formatValue}
							fontSize={12}
							stroke="oklch(var(--color-muted-foreground))"
							tickLine={false}
							axisLine={false}
							width={60}
						/>
						<Tooltip
							formatter={(value: number) => [formatValue(value), title]}
							labelFormatter={formatXAxis}
							contentStyle={{
								backgroundColor: "oklch(var(--color-card))",
								border: "1px solid oklch(var(--color-border))",
								borderRadius: "var(--radius)",
								fontSize: "12px",
								color: "oklch(var(--color-card-foreground))",
							}}
							labelStyle={{
								color: "oklch(var(--color-card-foreground))",
							}}
							itemStyle={{
								color: "oklch(var(--color-card-foreground))",
							}}
						/>
						<Area
							type="monotone"
							dataKey="value"
							stroke={color}
							strokeWidth={2}
							fillOpacity={1}
							fill={`url(#gradient-${title})`}
						/>
					</AreaChart>
				</ResponsiveContainer>
			</CardContent>
		</Card>
	);
}
