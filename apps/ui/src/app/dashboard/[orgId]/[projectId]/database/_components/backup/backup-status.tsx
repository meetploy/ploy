"use client";

import { AlertCircle, CheckCircle, RefreshCw, Shield } from "lucide-react";
import Link from "next/link";

import { Badge } from "@/lib/components/badge";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { Skeleton } from "@/lib/components/skeleton";
import { useApi } from "@/lib/fetch-client";

interface BackupStatusProps {
	orgId: string;
	organizationPlan: string;
}

const statusConfig = {
	active: {
		icon: CheckCircle,
		color: "text-green-500",
		label: "Active",
		variant: "default" as const,
	},
	inactive: {
		icon: AlertCircle,
		color: "text-yellow-500",
		label: "Inactive",
		variant: "secondary" as const,
	},
	starting: {
		icon: RefreshCw,
		color: "text-blue-500",
		label: "Starting",
		variant: "secondary" as const,
	},
	stopping: {
		icon: RefreshCw,
		color: "text-orange-500",
		label: "Stopping",
		variant: "secondary" as const,
	},
	error: {
		icon: AlertCircle,
		color: "text-red-500",
		label: "Error",
		variant: "destructive" as const,
	},
};

export function BackupStatus({ orgId, organizationPlan }: BackupStatusProps) {
	const api = useApi();
	const isPro = organizationPlan === "pro";

	const { data, isLoading, refetch } = api.useQuery(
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
			<Card>
				<CardHeader>
					<div className="flex items-center gap-2">
						<Shield className="h-5 w-5" />
						<CardTitle>Database Backups</CardTitle>
					</div>
					<CardDescription>
						Automatic backups require a Pro plan
					</CardDescription>
				</CardHeader>
				<CardContent>
					<p className="text-sm text-muted-foreground mb-4">
						Upgrade to Pro to enable continuous SQLite backups with
						point-in-time recovery.
					</p>
					<Button variant="outline" asChild>
						<Link href={`/dashboard/${orgId}/settings/billing`}>
							Upgrade to Pro
						</Link>
					</Button>
				</CardContent>
			</Card>
		);
	}

	if (isLoading) {
		return (
			<Card>
				<CardHeader>
					<CardTitle>Database Backups</CardTitle>
				</CardHeader>
				<CardContent>
					<Skeleton className="h-20 w-full" />
				</CardContent>
			</Card>
		);
	}

	const status = (data?.status as keyof typeof statusConfig) || "inactive";
	const config = statusConfig[status] || statusConfig.inactive;
	const StatusIcon = config.icon;

	return (
		<Card>
			<CardHeader>
				<div className="flex items-center justify-between">
					<div className="flex items-center gap-2">
						<Shield className="h-5 w-5" />
						<CardTitle>Database Backups</CardTitle>
					</div>
					<Badge variant={config.variant}>
						<StatusIcon
							className={`h-3 w-3 mr-1 ${config.color} ${status === "starting" || status === "stopping" ? "animate-spin" : ""}`}
						/>
						{config.label}
					</Badge>
				</div>
				<CardDescription>
					Continuous replication with 7-day retention
				</CardDescription>
			</CardHeader>
			<CardContent>
				<div className="space-y-4">
					<div className="grid grid-cols-2 gap-4 text-sm">
						<div>
							<p className="text-muted-foreground">Databases Backed Up</p>
							<p className="font-medium">{data?.databaseCount || 0}</p>
						</div>
						<div>
							<p className="text-muted-foreground">Last Check</p>
							<p className="font-medium">
								{data?.lastHeartbeat
									? new Date(data.lastHeartbeat).toLocaleString()
									: "Never"}
							</p>
						</div>
					</div>
					{data?.lastError && (
						<div className="p-3 bg-red-50 dark:bg-red-950 rounded-md text-sm text-red-600 dark:text-red-400">
							{data.lastError}
						</div>
					)}
					<Button variant="outline" size="sm" onClick={() => refetch()}>
						<RefreshCw className="h-4 w-4 mr-2" />
						Refresh Status
					</Button>
				</div>
			</CardContent>
		</Card>
	);
}
