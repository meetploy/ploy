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

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Skeleton } from "@/lib/components/skeleton";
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
	color = "hsl(var(--primary))",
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
							className="stroke-muted"
							vertical={false}
						/>
						<XAxis
							dataKey="timestamp"
							tickFormatter={formatXAxis}
							className="text-xs"
							stroke="hsl(var(--muted-foreground))"
							tickLine={false}
							axisLine={false}
						/>
						<YAxis
							tickFormatter={formatValue}
							className="text-xs"
							stroke="hsl(var(--muted-foreground))"
							tickLine={false}
							axisLine={false}
							width={60}
						/>
						<Tooltip
							formatter={(value: number) => [formatValue(value), title]}
							labelFormatter={formatXAxis}
							contentStyle={{
								backgroundColor: "hsl(var(--card))",
								border: "1px solid hsl(var(--border))",
								borderRadius: "var(--radius)",
								fontSize: "12px",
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
