"use client";

import { Calendar, CheckCircle, Clock, Loader2, XCircle } from "lucide-react";
import { useEffect, useState } from "react";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/lib/components/alert-dialog";
import { Button } from "@/lib/components/button";
import { Input } from "@/lib/components/input";
import { Label } from "@/lib/components/label";
import { useApi } from "@/lib/fetch-client";

interface PitrRestoreDialogProps {
	orgId: string;
	databaseId: string;
	databaseName: string;
	oldestSnapshotDate?: string;
	onRestoreInitiated?: () => void;
}

function formatDateTimeLocal(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	return `${year}-${month}-${day}T${hours}:${minutes}`;
}

type RestoreState = "idle" | "submitting" | "polling" | "completed" | "failed";

export function PitrRestoreDialog({
	orgId,
	databaseId,
	databaseName,
	oldestSnapshotDate,
	onRestoreInitiated,
}: PitrRestoreDialogProps) {
	const api = useApi();
	const [open, setOpen] = useState(false);
	const [targetDateTime, setTargetDateTime] = useState<string>("");
	const [error, setError] = useState<string | null>(null);
	const [restoreState, setRestoreState] = useState<RestoreState>("idle");
	const [restoreId, setRestoreId] = useState<string | null>(null);

	const restoreMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/databases/{databaseId}/restore",
	);

	const now = new Date();
	const minDate = oldestSnapshotDate
		? formatDateTimeLocal(new Date(oldestSnapshotDate))
		: undefined;
	const maxDate = formatDateTimeLocal(now);

	// Poll restore status using generated API client
	const { data: restoreStatus } = api.useQuery(
		"get",
		"/orgs/{orgId}/databases/{databaseId}/restore/{restoreId}",
		{
			params: {
				path: { orgId, databaseId, restoreId: restoreId || "" },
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
			onRestoreInitiated?.();
		} else if (restoreStatus.status === "failed") {
			setRestoreState("failed");
			setError(restoreStatus.errorMessage || "Restore failed");
		}
	}, [restoreStatus, restoreState, onRestoreInitiated]);

	const handleRestore = async () => {
		if (!targetDateTime) {
			setError("Please select a date and time");
			return;
		}

		const selectedDate = new Date(targetDateTime);

		if (selectedDate > now) {
			setError("Cannot restore to a future time");
			return;
		}

		if (oldestSnapshotDate && selectedDate < new Date(oldestSnapshotDate)) {
			setError("Selected time is before the oldest available backup");
			return;
		}

		setError(null);
		setRestoreState("submitting");

		try {
			const result = await restoreMutation.mutateAsync({
				params: { path: { orgId, databaseId } },
				body: { targetTimestamp: selectedDate.toISOString() },
			});

			setRestoreId(result.restoreId);
			setRestoreState("polling");
		} catch (err) {
			setRestoreState("idle");
			setError(
				err instanceof Error ? err.message : "Failed to initiate restore",
			);
		}
	};

	const handleOpenChange = (isOpen: boolean) => {
		// Don't allow closing while polling
		if (!isOpen && restoreState === "polling") {
			return;
		}

		setOpen(isOpen);
		if (!isOpen) {
			setTargetDateTime("");
			setError(null);
			setRestoreState("idle");
			setRestoreId(null);
		}
	};

	const isProcessing =
		restoreState === "submitting" || restoreState === "polling";

	return (
		<AlertDialog open={open} onOpenChange={handleOpenChange}>
			<AlertDialogTrigger asChild>
				<Button variant="outline" size="sm">
					<Clock className="h-4 w-4 mr-2" />
					Point-in-Time Restore
				</Button>
			</AlertDialogTrigger>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle className="flex items-center gap-2">
						<Calendar className="h-5 w-5" />
						Point-in-Time Restore
					</AlertDialogTitle>
					<AlertDialogDescription>
						Restore <strong>{databaseName}</strong> to a specific point in time.
						Select the exact date and time you want to restore to.
					</AlertDialogDescription>
				</AlertDialogHeader>

				<div className="space-y-4 py-4">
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
					) : (
						<>
							<div className="space-y-2">
								<Label htmlFor="restore-datetime">Restore to</Label>
								<Input
									id="restore-datetime"
									type="datetime-local"
									value={targetDateTime}
									onChange={(e) => {
										setTargetDateTime(e.target.value);
										setError(null);
									}}
									min={minDate}
									max={maxDate}
									className="w-full"
									disabled={isProcessing}
								/>
								{oldestSnapshotDate ? (
									<p className="text-xs text-muted-foreground">
										Available range:{" "}
										{new Date(oldestSnapshotDate).toLocaleString()} - Now
									</p>
								) : (
									<p className="text-xs text-muted-foreground">
										Select a time within the backup window. Backups are created
										continuously after the first database write.
									</p>
								)}
							</div>

							{error && <p className="text-sm text-destructive">{error}</p>}

							<div className="rounded-md bg-amber-50 dark:bg-amber-950 p-3 text-sm text-amber-800 dark:text-amber-200">
								<strong>Warning:</strong> This will overwrite the current
								database with data from the selected point in time. This action
								cannot be undone.
							</div>
						</>
					)}
				</div>

				<AlertDialogFooter>
					{restoreState === "completed" || restoreState === "failed" ? (
						<Button onClick={() => handleOpenChange(false)}>Close</Button>
					) : (
						<>
							<AlertDialogCancel disabled={isProcessing}>
								Cancel
							</AlertDialogCancel>
							<AlertDialogAction
								onClick={(e) => {
									e.preventDefault();
									handleRestore();
								}}
								disabled={isProcessing || !targetDateTime}
								className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
							>
								{restoreState === "submitting" ? (
									<>
										<Loader2 className="h-4 w-4 mr-2 animate-spin" />
										Submitting...
									</>
								) : (
									"Restore Database"
								)}
							</AlertDialogAction>
						</>
					)}
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
