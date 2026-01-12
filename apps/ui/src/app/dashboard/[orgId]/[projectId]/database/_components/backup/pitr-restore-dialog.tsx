"use client";

import { Calendar, Clock } from "lucide-react";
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

	const restoreMutation = api.useMutation(
		"post",
		"/orgs/{orgId}/databases/{databaseId}/restore",
	);

	const now = new Date();
	const minDate = oldestSnapshotDate
		? formatDateTimeLocal(new Date(oldestSnapshotDate))
		: undefined;
	const maxDate = formatDateTimeLocal(now);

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

		try {
			await restoreMutation.mutateAsync({
				params: { path: { orgId, databaseId } },
				body: { targetTimestamp: selectedDate.toISOString() },
			});

			setOpen(false);
			setTargetDateTime("");
			onRestoreInitiated?.();
		} catch {
			// Error handling is done by the mutation
		}
	};

	const handleOpenChange = (isOpen: boolean) => {
		setOpen(isOpen);
		if (!isOpen) {
			setTargetDateTime("");
			setError(null);
		}
	};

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
						/>
						{oldestSnapshotDate && (
							<p className="text-xs text-muted-foreground">
								Available range: {new Date(oldestSnapshotDate).toLocaleString()}{" "}
								- Now
							</p>
						)}
					</div>

					{error && <p className="text-sm text-destructive">{error}</p>}

					{restoreMutation.error && (
						<p className="text-sm text-destructive">
							{restoreMutation.error.message || "Failed to initiate restore"}
						</p>
					)}

					<div className="rounded-md bg-amber-50 dark:bg-amber-950 p-3 text-sm text-amber-800 dark:text-amber-200">
						<strong>Warning:</strong> This will overwrite the current database
						with data from the selected point in time. This action cannot be
						undone.
					</div>
				</div>

				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction
						onClick={(e) => {
							e.preventDefault();
							handleRestore();
						}}
						disabled={restoreMutation.isPending || !targetDateTime}
						className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
					>
						{restoreMutation.isPending ? "Restoring..." : "Restore Database"}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
