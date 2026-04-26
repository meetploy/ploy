"use client";

import { CheckCircle, Clock, Loader2, RotateCcw, XCircle } from "lucide-react";
import { useEffect, useState } from "react";

import { useApi } from "@/lib/fetch-client";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	Button,
	Skeleton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	Time,
} from "@meetploy/storybook";

import { PitrRestoreDialog } from "./pitr-restore-dialog";

interface SnapshotListProps {
	orgId: string;
	databaseId: string;
	databaseName: string;
}

function formatBytes(bytes: number | null): string {
	if (!bytes) {
		return "N/A";
	}
	const sizes = ["Bytes", "KB", "MB", "GB"];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${sizes[i]}`;
}

type RestoreState = "idle" | "submitting" | "polling" | "completed" | "failed";

export function SnapshotList({
	orgId,
	databaseId,
	databaseName,
}: SnapshotListProps) {
	const api = useApi();
	const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
	const [selectedSnapshot, setSelectedSnapshot] = useState<string | null>(null);
	const [restoreState, setRestoreState] = useState<RestoreState>("idle");
	const [restoreId, setRestoreId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const { data, isLoading, refetch } = api.useQuery(
		"get",
		"/orgs/{orgId}/databases/{databaseId}/snapshots",
		{
			params: {
				path: { orgId, databaseId },
				query: { limit: "20" },
			},
		},
	);

	const restoreMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/databases/{databaseId}/restore",
	);

	// Poll restore status using generated API client
	const { data: restoreStatus } = api.useQuery(
		"get",
		"/orgs/{orgId}/databases/{databaseId}/restore/{restoreId}",
		{
			params: {
				path: { orgId, databaseId, restoreId: restoreId ?? "" },
			},
		},
		{
			enabled: restoreState === "polling" && !!restoreId,
			refetchInterval: 1000,
		},
	);

	// Handle restore status changes
	useEffect(() => {
		if (!restoreStatus || restoreState !== "polling") {
			return;
		}

		if (restoreStatus.status === "completed") {
			setRestoreState("completed");
			void refetch();
		} else if (restoreStatus.status === "failed") {
			setRestoreState("failed");
			setError(restoreStatus.errorMessage ?? "Restore failed");
		}
	}, [restoreStatus, restoreState, refetch]);

	const handleRestore = async () => {
		if (!selectedSnapshot) {
			return;
		}

		setError(null);
		setRestoreState("submitting");

		try {
			const result = await restoreMutation.mutateAsync({
				params: { path: { orgId, databaseId } },
				body: { snapshotId: selectedSnapshot },
			});

			setRestoreId(result.restoreId);
			setRestoreState("polling");
		} catch (err) {
			setRestoreState("failed");
			setError(
				err instanceof Error ? err.message : "Failed to initiate restore",
			);
		}
	};

	const handleDialogClose = (open: boolean) => {
		// Don't allow closing while polling
		if (!open && restoreState === "polling") {
			return;
		}

		setRestoreDialogOpen(open);
		if (!open) {
			setSelectedSnapshot(null);
			setRestoreState("idle");
			setRestoreId(null);
			setError(null);
		}
	};

	const isProcessing =
		restoreState === "submitting" || restoreState === "polling";

	if (isLoading) {
		return (
			<div className="space-y-2">
				<Skeleton className="h-10 w-full" />
				<Skeleton className="h-10 w-full" />
				<Skeleton className="h-10 w-full" />
			</div>
		);
	}

	// Get oldest snapshot date for PITR range
	const oldestSnapshotDate =
		data?.oldestRestorePoint ??
		(data?.snapshots && data.snapshots.length > 0
			? data.snapshots[data.snapshots.length - 1]?.createdAt
			: undefined);

	if (!data?.snapshots?.length) {
		return (
			<div className="space-y-4">
				<div className="flex justify-end">
					<PitrRestoreDialog
						orgId={orgId}
						databaseId={databaseId}
						databaseName={databaseName}
						onRestoreInitiated={() => refetch()}
					/>
				</div>
				<div className="text-center py-8 text-muted-foreground">
					<Clock className="h-8 w-8 mx-auto mb-2" />
					<p>
						{data?.oldestRestorePoint
							? "Snapshot history is managed by Turso Cloud"
							: "No snapshots available yet"}
					</p>
					{data?.oldestRestorePoint ? (
						<p className="text-sm">
							Turso Cloud point-in-time restore is available from{" "}
							<Time timestamp={data.oldestRestorePoint} />
						</p>
					) : (
						<p className="text-sm">
							Managed backups are still available for point-in-time restore
						</p>
					)}
				</div>
			</div>
		);
	}

	return (
		<div className="space-y-4">
			<div className="flex justify-end">
				<PitrRestoreDialog
					orgId={orgId}
					databaseId={databaseId}
					databaseName={databaseName}
					oldestSnapshotDate={oldestSnapshotDate}
					onRestoreInitiated={() => refetch()}
				/>
			</div>
			<Table>
				<TableHeader>
					<TableRow>
						<TableHead>Created</TableHead>
						<TableHead>Generation</TableHead>
						<TableHead>Size</TableHead>
						<TableHead className="text-right">Actions</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{data.snapshots.map((snapshot) => (
						<TableRow key={snapshot.id}>
							<TableCell>
								<Time timestamp={snapshot.createdAt} />
							</TableCell>
							<TableCell className="font-mono text-xs">
								{snapshot.generation.substring(0, 8)}...
							</TableCell>
							<TableCell>{formatBytes(snapshot.sizeBytes)}</TableCell>
							<TableCell className="text-right">
								<Button
									variant="ghost"
									size="sm"
									onClick={() => {
										setSelectedSnapshot(snapshot.id);
										setRestoreDialogOpen(true);
									}}
								>
									<RotateCcw className="h-4 w-4 mr-1" />
									Restore
								</Button>
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>

			<AlertDialog open={restoreDialogOpen} onOpenChange={handleDialogClose}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Restore Database</AlertDialogTitle>
						<AlertDialogDescription>
							{restoreState === "idle" && (
								<>
									This will restore <strong>{databaseName}</strong> to the
									selected snapshot. Current data will be overwritten. This
									action cannot be undone.
								</>
							)}
						</AlertDialogDescription>
					</AlertDialogHeader>

					{restoreState === "completed" ? (
						<div className="flex flex-col items-center gap-3 py-4">
							<CheckCircle className="h-12 w-12 text-green-500" />
							<p className="text-lg font-medium">Restore Completed</p>
							<p className="text-sm text-muted-foreground">
								Database has been restored successfully.
							</p>
						</div>
					) : restoreState === "failed" ? (
						<div className="flex flex-col items-center gap-3 py-4">
							<XCircle className="h-12 w-12 text-destructive" />
							<p className="text-lg font-medium">Restore Failed</p>
							{error && (
								<p className="text-sm text-destructive text-center max-w-sm">
									{error}
								</p>
							)}
						</div>
					) : restoreState === "polling" ? (
						<div className="flex flex-col items-center gap-3 py-4">
							<Loader2 className="h-12 w-12 animate-spin text-primary" />
							<p className="text-lg font-medium">Restoring Database...</p>
							<p className="text-sm text-muted-foreground">
								This may take a few moments.
							</p>
						</div>
					) : null}

					<AlertDialogFooter>
						{restoreState === "completed" || restoreState === "failed" ? (
							<Button
								onClick={() => {
									handleDialogClose(false);
								}}
							>
								Close
							</Button>
						) : (
							<>
								<AlertDialogCancel disabled={isProcessing}>
									Cancel
								</AlertDialogCancel>
								<AlertDialogAction
									onClick={(e) => {
										e.preventDefault();
										void handleRestore();
									}}
									disabled={isProcessing}
									className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
								>
									{restoreState === "submitting" ? (
										<>
											<Loader2 className="h-4 w-4 mr-2 animate-spin" />
											Submitting...
										</>
									) : (
										"Confirm Restore"
									)}
								</AlertDialogAction>
							</>
						)}
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
