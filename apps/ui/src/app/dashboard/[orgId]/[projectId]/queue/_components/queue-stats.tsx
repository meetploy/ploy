"use client";

import {
	AlertCircle,
	CheckCircle,
	Clock,
	Loader2,
	XCircle,
} from "lucide-react";

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Skeleton } from "@/lib/components/skeleton";
import { useApi } from "@/lib/fetch-client";

interface QueueStatsProps {
	projectId: string;
}

export function QueueStats({ projectId }: QueueStatsProps) {
	const api = useApi();

	const { data, isLoading, error } = api.useQuery(
		"get",
		"/projects/{id}/queue/stats",
		{
			params: {
				path: { id: projectId },
			},
		},
		{
			refetchInterval: 10000,
		},
	);

	if (isLoading) {
		return (
			<div className="grid gap-4 md:grid-cols-5">
				{[...Array(5)].map((_, i) => (
					<Card key={i}>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<Skeleton className="h-4 w-20" />
						</CardHeader>
						<CardContent>
							<Skeleton className="h-8 w-16" />
						</CardContent>
					</Card>
				))}
			</div>
		);
	}

	if (error || !data?.totals) {
		return (
			<Card>
				<CardContent className="pt-6">
					<p className="text-sm text-muted-foreground">
						Failed to load queue statistics
					</p>
				</CardContent>
			</Card>
		);
	}

	const { totals } = data;

	const stats = [
		{
			label: "Pending",
			value: totals.pending,
			icon: Clock,
			color: "text-yellow-500",
		},
		{
			label: "Processing",
			value: totals.processing,
			icon: Loader2,
			color: "text-blue-500",
		},
		{
			label: "Acknowledged",
			value: totals.acknowledged,
			icon: CheckCircle,
			color: "text-green-500",
		},
		{
			label: "Failed",
			value: totals.failed,
			icon: XCircle,
			color: "text-red-500",
		},
		{
			label: "Dead Letter",
			value: totals.deadLetter,
			icon: AlertCircle,
			color: "text-orange-500",
		},
	];

	return (
		<div className="grid gap-4 md:grid-cols-5">
			{stats.map((stat) => (
				<Card key={stat.label}>
					<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
						<CardTitle className="text-sm font-medium">{stat.label}</CardTitle>
						<stat.icon className={`h-4 w-4 ${stat.color}`} />
					</CardHeader>
					<CardContent>
						<div className="text-2xl font-bold">{stat.value}</div>
					</CardContent>
				</Card>
			))}
		</div>
	);
}
