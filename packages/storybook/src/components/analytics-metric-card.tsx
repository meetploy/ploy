"use client";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import type { LucideIcon } from "lucide-react";

export interface AnalyticsMetricCardProps {
	title: string;
	value: string | number;
	/** Secondary line under the value, e.g. a per-request average. */
	description?: string;
	icon: LucideIcon;
	trend?: {
		value: number;
		isPositive: boolean;
	};
	isLoading?: boolean;
	iconColor?: string;
	className?: string;
}

export function AnalyticsMetricCard({
	title,
	value,
	description,
	icon: Icon,
	trend,
	isLoading,
	iconColor = "text-muted-foreground",
	className,
}: AnalyticsMetricCardProps) {
	return (
		<Card className={cn("py-4", className)}>
			<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
				<CardTitle className="text-sm font-medium">{title}</CardTitle>
				<Icon className={cn("h-4 w-4", iconColor)} />
			</CardHeader>
			<CardContent>
				{isLoading ? (
					<Skeleton className="h-8 w-24" />
				) : (
					<>
						<div className="text-2xl font-bold">{value}</div>
						{description && (
							<p className="text-muted-foreground text-xs">{description}</p>
						)}
						{trend && (
							<p
								className={cn(
									"text-xs",
									trend.isPositive ? "text-green-600" : "text-red-600",
								)}
							>
								{trend.isPositive ? "+" : ""}
								{trend.value}% from last period
							</p>
						)}
					</>
				)}
			</CardContent>
		</Card>
	);
}
