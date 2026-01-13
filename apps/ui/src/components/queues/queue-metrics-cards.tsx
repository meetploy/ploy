"use client";

import {
	CheckCircle2,
	Clock,
	Loader2,
	MailWarning,
	XCircle,
} from "lucide-react";

import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

interface QueueMetrics {
	pending: number;
	processing: number;
	acknowledged: number;
	failed: number;
	deadLetter: number;
}

interface QueueMetricsCardsProps {
	metrics: QueueMetrics | undefined;
	isLoading: boolean;
}

export function QueueMetricsCards({
	metrics,
	isLoading,
}: QueueMetricsCardsProps) {
	return (
		<div className="grid gap-4 md:grid-cols-5">
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Pending</CardTitle>
					<Clock className="h-4 w-4 text-muted-foreground" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.pending ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Processing</CardTitle>
					<Loader2 className="h-4 w-4 text-muted-foreground" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.processing ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Acknowledged</CardTitle>
					<CheckCircle2 className="h-4 w-4 text-green-500" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.acknowledged ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Failed</CardTitle>
					<XCircle className="h-4 w-4 text-red-500" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.failed ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
			<Card>
				<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
					<CardTitle className="text-sm font-medium">Dead Letter</CardTitle>
					<MailWarning className="h-4 w-4 text-orange-500" />
				</CardHeader>
				<CardContent>
					<div className="text-2xl font-bold">
						{isLoading ? (
							<Loader2 className="h-5 w-5 animate-spin" />
						) : (
							(metrics?.deadLetter ?? 0)
						)}
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
