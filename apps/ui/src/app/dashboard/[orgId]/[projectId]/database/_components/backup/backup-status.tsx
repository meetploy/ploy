"use client";

import { AlertCircle, CheckCircle, RefreshCw, Shield } from "lucide-react";
import Link from "next/link";

import { useApi } from "@/lib/fetch-client";

import { isPaidPlan } from "@meetploy/shared";
import {
	Button,
	GlassContainer,
	Skeleton,
	Tag,
	Time,
} from "@meetploy/storybook";

interface BackupStatusProps {
	orgId: string;
	organizationPlan: string;
}

const statusConfig = {
	active: {
		icon: CheckCircle,
		color: "text-green-500",
		label: "Active",
		variant: "success" as const,
	},
	inactive: {
		icon: AlertCircle,
		color: "text-yellow-500",
		label: "Inactive",
		variant: "warning" as const,
	},
	starting: {
		icon: RefreshCw,
		color: "text-blue-500",
		label: "Starting",
		variant: "blue" as const,
	},
	stopping: {
		icon: RefreshCw,
		color: "text-orange-500",
		label: "Stopping",
		variant: "orange" as const,
	},
	error: {
		icon: AlertCircle,
		color: "text-red-500",
		label: "Error",
		variant: "error" as const,
	},
};

export function BackupStatus({ orgId, organizationPlan }: BackupStatusProps) {
	const api = useApi();
	const isPro = isPaidPlan(organizationPlan);

	const { data, isLoading, refetch, isFetching } = api.useQuery(
		"get",
		"/orgs/{orgId}/backup/status",
		{
			params: { path: { orgId } },
		},
		{
			enabled: isPro,
		},
	);

	if (!isPro) {
		return (
			<GlassContainer rounded="2xl" shadow="lg" className="p-6">
				<div className="flex items-start gap-4">
					<div className="p-3 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400">
						<Shield className="w-6 h-6" />
					</div>
					<div className="flex-1">
						<h2 className="text-lg font-semibold dark:text-white text-gray-900 mb-1">
							Database Backups
						</h2>
						<p className="text-sm dark:text-gray-400 text-gray-500 mb-4">
							Automatic backups require a Pro plan. Upgrade to enable managed
							backups with point-in-time recovery.
						</p>
						<Button
							variant="outline"
							render={<Link href={`/dashboard/${orgId}/settings/billing`} />}
						>
							Upgrade to Pro
						</Button>
					</div>
				</div>
			</GlassContainer>
		);
	}

	if (isLoading) {
		return (
			<GlassContainer rounded="2xl" shadow="lg" className="p-6">
				<div className="flex items-start gap-4">
					<Skeleton className="w-12 h-12 rounded-xl" />
					<div className="flex-1">
						<Skeleton className="h-6 w-48 mb-2" />
						<Skeleton className="h-4 w-64" />
					</div>
				</div>
				<div className="grid grid-cols-1 md:grid-cols-2 gap-8 mt-8 pt-8 border-t dark:border-white/[0.08] border-gray-200">
					<Skeleton className="h-16 w-full" />
					<Skeleton className="h-16 w-full" />
				</div>
			</GlassContainer>
		);
	}

	const status = (data?.status as keyof typeof statusConfig) ?? "inactive";
	const config = statusConfig[status] ?? statusConfig.inactive;
	const StatusIcon = config.icon;
	const isSpinning = status === "starting" || status === "stopping";
	const usesTursoCloud = data?.storageMode === "turso-cloud";

	return (
		<GlassContainer rounded="2xl" shadow="lg" className="p-6">
			<div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6">
				<div className="flex items-start gap-4">
					<div className="p-3 rounded-xl bg-blue-500/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400">
						<Shield className="w-6 h-6" />
					</div>
					<div>
						<div className="flex items-center gap-3 mb-1">
							<h2 className="text-lg font-semibold dark:text-white text-gray-900">
								Database Backups
							</h2>
							<Tag
								variant={config.variant}
								icon={
									<StatusIcon className={isSpinning ? "animate-spin" : ""} />
								}
							>
								{config.label}
							</Tag>
						</div>
						<p className="text-sm dark:text-gray-400 text-gray-500">
							{usesTursoCloud
								? "Turso Cloud point-in-time recovery"
								: "Managed backups with point-in-time recovery"}
						</p>
					</div>
				</div>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-2 gap-8 mt-8 pt-8 border-t dark:border-white/[0.08] border-gray-200">
				<div className="flex flex-col gap-1">
					<span className="text-sm dark:text-gray-400 text-gray-500">
						Databases Backed Up
					</span>
					<span className="text-2xl font-bold dark:text-white text-gray-900">
						{data?.databaseCount ?? 0}
					</span>
				</div>

				<div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
					<div className="flex flex-col gap-1">
						<span className="text-sm dark:text-gray-400 text-gray-500">
							Last Check
						</span>
						<span className="text-base font-medium dark:text-white text-gray-900 font-mono">
							{data?.lastHeartbeat ? (
								<Time timestamp={data.lastHeartbeat} />
							) : (
								"Never"
							)}
						</span>
					</div>

					<Button
						variant="outline"
						size="sm"
						onClick={() => refetch()}
						disabled={isFetching}
					>
						<RefreshCw
							className={`h-4 w-4 mr-2 ${isFetching ? "animate-spin" : ""}`}
						/>
						Refresh Status
					</Button>
				</div>
			</div>

			{data?.oldestRestorePoint && (
				<div className="mt-6 text-sm dark:text-gray-400 text-gray-500">
					Point-in-time restore available from{" "}
					<Time timestamp={data.oldestRestorePoint} /> onward
				</div>
			)}

			{data?.lastError && (
				<div className="mt-6 p-4 rounded-xl bg-red-500/10 border border-red-500/20 text-sm text-red-600 dark:text-red-400">
					{data.lastError}
				</div>
			)}
		</GlassContainer>
	);
}
