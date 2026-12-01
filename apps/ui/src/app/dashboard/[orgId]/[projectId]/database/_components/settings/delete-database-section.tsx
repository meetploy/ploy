"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useApi } from "@/lib/fetch-client";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
} from "@meetploy/storybook";

interface DeleteDatabaseSectionProps {
	orgId: string;
	databaseId: string;
	databaseName: string;
	canDelete: boolean;
	onDeleted?: () => void;
}

export function DeleteDatabaseSection({
	orgId,
	databaseId,
	databaseName,
	canDelete,
	onDeleted,
}: DeleteDatabaseSectionProps) {
	const [dialogOpen, setDialogOpen] = useState(false);
	const [confirmation, setConfirmation] = useState("");

	const api = useApi();
	const queryClient = useQueryClient();
	const deleteMutation = api.useMutation(
		"delete",
		"/orgs/org/{orgId}/db/{databaseId}",
	);

	const handleDelete = async () => {
		try {
			await deleteMutation.mutateAsync({
				params: { path: { orgId, databaseId } },
				body: { confirm: "DELETE" },
			});
			setDialogOpen(false);
			setConfirmation("");
			// Every project filter of the databases list may include it.
			void queryClient.invalidateQueries({
				queryKey: ["get", "/orgs/{id}/databases"],
			});
			toast.success(`Database ${databaseName} deleted`);
			onDeleted?.();
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to delete database",
			);
		}
	};

	return (
		<>
			<div className="rounded-md border border-destructive/20 bg-destructive/5 p-4">
				<div className="flex items-start gap-3">
					<Trash2 className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
					<div>
						<h4 className="text-sm font-medium text-destructive">
							Delete database
						</h4>
						<p className="mt-1 text-sm text-muted-foreground">
							Permanently deletes{" "}
							<code className="font-mono">{databaseName}</code> and its storage.
							A database a project still binds in{" "}
							<code className="font-mono">ploy.yaml</code> cannot be deleted;
							remove the binding and redeploy, or delete the project, first.
						</p>
						{!canDelete && (
							<p className="mt-2 text-sm text-muted-foreground">
								Only organization owners and admins can delete a database.
							</p>
						)}
					</div>
				</div>
			</div>

			<Dialog
				open={dialogOpen}
				onOpenChange={(open) => {
					setDialogOpen(open);
					if (!open) {
						setConfirmation("");
					}
				}}
			>
				<Button
					variant="destructive"
					onClick={() => setDialogOpen(true)}
					disabled={!canDelete || deleteMutation.isPending}
				>
					Delete Database
				</Button>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Delete {databaseName}?</DialogTitle>
						<DialogDescription>
							This permanently deletes the database, its storage and all of its
							data. This action cannot be undone.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-2">
						<Label htmlFor="delete-database-confirmation">
							Type <span className="font-mono">{databaseName}</span> to confirm
						</Label>
						<Input
							id="delete-database-confirmation"
							value={confirmation}
							onChange={(event) => setConfirmation(event.target.value)}
							placeholder={databaseName}
							autoComplete="off"
						/>
					</div>
					<DialogFooter>
						<Button
							variant="outline"
							onClick={() => setDialogOpen(false)}
							disabled={deleteMutation.isPending}
						>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => void handleDelete()}
							disabled={
								confirmation !== databaseName || deleteMutation.isPending
							}
						>
							{deleteMutation.isPending ? "Deleting..." : "Delete Database"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
