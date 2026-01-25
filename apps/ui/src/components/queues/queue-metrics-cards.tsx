"use client";

import {
	CheckCircle2,
	Clock,
	Loader2,
	MailWarning,
	XCircle,
} from "lucide-react";

import { GlassContainer } from "@meetploy/storybook";

import type { LucideIcon } from "lucide-react";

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

function StatusCard({
	title,
	count,
	icon: Icon,
	iconColor,
	isLoading,
}: {
	title: string;
	count: number;
	icon: LucideIcon;
	iconColor: string;
	isLoading: boolean;
}) {
	return (
		<GlassContainer
			rounded="xl"
			shadow="sm"
			className="p-5 flex flex-col justify-between h-full"
		>
			<div className="flex justify-between items-start mb-4">
				<span className="text-sm font-medium dark:text-gray-400 text-gray-600">
					{title}
				</span>
				<div
					className={`flex items-center justify-center w-8 h-8 rounded-lg dark:bg-white/[0.06] bg-black/[0.04] backdrop-blur-sm ${iconColor}`}
				>
					<Icon className="w-4 h-4" />
				</div>
			</div>
			<div className="mt-auto">
				{isLoading ? (
					<Loader2 className="h-6 w-6 animate-spin dark:text-gray-400 text-gray-500" />
				) : (
					<span className="text-3xl font-semibold dark:text-white text-gray-900 tracking-tight">
						{count}
					</span>
				)}
			</div>
		</GlassContainer>
	);
}

export function QueueMetricsCards({
	metrics,
	isLoading,
}: QueueMetricsCardsProps) {
	return (
		<div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-5 gap-4">
			<StatusCard
				title="Pending"
				count={metrics?.pending ?? 0}
				icon={Clock}
				iconColor="dark:text-gray-400 text-gray-500"
				isLoading={isLoading}
			/>
			<StatusCard
				title="Processing"
				count={metrics?.processing ?? 0}
				icon={Loader2}
				iconColor="dark:text-blue-400 text-blue-500"
				isLoading={isLoading}
			/>
			<StatusCard
				title="Acknowledged"
				count={metrics?.acknowledged ?? 0}
				icon={CheckCircle2}
				iconColor="dark:text-green-400 text-green-500"
				isLoading={isLoading}
			/>
			<StatusCard
				title="Failed"
				count={metrics?.failed ?? 0}
				icon={XCircle}
				iconColor="dark:text-red-400 text-red-500"
				isLoading={isLoading}
			/>
			<StatusCard
				title="Dead Letter"
				count={metrics?.deadLetter ?? 0}
				icon={MailWarning}
				iconColor="dark:text-orange-400 text-orange-500"
				isLoading={isLoading}
			/>
		</div>
	);
}
