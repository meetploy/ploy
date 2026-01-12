"use client";

import { Clock, RotateCcw } from "lucide-react";
import { useState } from "react";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/lib/components/alert-dialog";
import { Button } from "@/lib/components/button";
import { Skeleton } from "@/lib/components/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/lib/components/table";
import { useApi } from "@/lib/fetch-client";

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

export function SnapshotList({
	orgId,
	databaseId,
	databaseName,
}: SnapshotListProps) {
	const api = useApi();
	const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
	const [selectedSnapshot, setSelectedSnapshot] = useState<string | null>(null);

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

	const handleRestore = async () => {
		if (!selectedSnapshot) {
			return;
		}

		try {
			await restoreMutation.mutateAsync({
				params: { path: { orgId, databaseId } },
				body: { snapshotId: selectedSnapshot },
			});

			setRestoreDialogOpen(false);
			setSelectedSnapshot(null);
			refetch();
		} catch {
			// Error handling is done by the mutation
		}
	};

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
		data?.snapshots && data.snapshots.length > 0
			? data.snapshots[data.snapshots.length - 1]?.createdAt
			: undefined;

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
					<p>No snapshots available yet</p>
					<p className="text-sm">
						Snapshots are created automatically every hour
					</p>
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
								{new Date(snapshot.createdAt).toLocaleString()}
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

			<AlertDialog open={restoreDialogOpen} onOpenChange={setRestoreDialogOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Restore Database</AlertDialogTitle>
						<AlertDialogDescription>
							This will restore <strong>{databaseName}</strong> to the selected
							snapshot. Current data will be overwritten. This action cannot be
							undone.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							onClick={handleRestore}
							disabled={restoreMutation.isPending}
							className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
						>
							{restoreMutation.isPending ? "Restoring..." : "Confirm Restore"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
