"use client";

import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useDashboardContext } from "@/lib/dashboard-context";
import { useApi } from "@/lib/fetch-client";

import { canManageOrganization } from "@meetploy/shared";
import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
} from "@meetploy/storybook";

import { DeleteDatabaseSection } from "./delete-database-section";

interface ProjectSettingsTabProps {
	mode: "project";
	projectId: string;
	bindingName: string;
	databaseName: string;
}

interface OrgSettingsTabProps {
	mode: "org";
	orgId: string;
	databaseId: string;
	databaseName: string;
	onDeleted?: () => void;
}

type SettingsTabProps = ProjectSettingsTabProps | OrgSettingsTabProps;

const CONFIRMATION_WORD = "DELETE";

export function SettingsTab(props: SettingsTabProps) {
	const [dialogOpen, setDialogOpen] = useState(false);
	const [confirmation, setConfirmation] = useState("");

	const api = useApi();
	const queryClient = useQueryClient();
	const { selectedOrganization } = useDashboardContext();

	const canReset = canManageOrganization(selectedOrganization?.userRole);

	const projectResetMutation = api.useMutation(
		"post",
		"/projects/{id}/db/{bindingName}/reset",
	);
	const orgResetMutation = api.useMutation(
		"post",
		"/orgs/org/{orgId}/db/{databaseId}/reset",
	);

	const isProjectMode = props.mode === "project";
	const resetMutation = isProjectMode ? projectResetMutation : orgResetMutation;

	const invalidateDatabaseQueries = () => {
		const queryKeys =
			props.mode === "project"
				? [
						api.queryOptions("get", "/projects/{id}/db/{bindingName}/tables", {
							params: {
								path: { id: props.projectId, bindingName: props.bindingName },
							},
						}).queryKey,
						api.queryOptions("get", "/projects/{id}/db/{bindingName}/schema", {
							params: {
								path: { id: props.projectId, bindingName: props.bindingName },
							},
						}).queryKey,
					]
				: [
						api.queryOptions(
							"get",
							"/orgs/org/{orgId}/db/{databaseId}/tables",
							{
								params: {
									path: { orgId: props.orgId, databaseId: props.databaseId },
								},
							},
						).queryKey,
						api.queryOptions(
							"get",
							"/orgs/org/{orgId}/db/{databaseId}/schema",
							{
								params: {
									path: { orgId: props.orgId, databaseId: props.databaseId },
								},
							},
						).queryKey,
					];

		for (const queryKey of queryKeys) {
			void queryClient.invalidateQueries({ queryKey });
		}
	};

	const handleReset = async () => {
		try {
			const result =
				props.mode === "project"
					? await projectResetMutation.mutateAsync({
							params: {
								path: { id: props.projectId, bindingName: props.bindingName },
							},
							body: { confirm: CONFIRMATION_WORD },
						})
					: await orgResetMutation.mutateAsync({
							params: {
								path: { orgId: props.orgId, databaseId: props.databaseId },
							},
							body: { confirm: CONFIRMATION_WORD },
						});

			invalidateDatabaseQueries();
			setDialogOpen(false);
			setConfirmation("");
			toast.success(
				result.droppedTables === 0
					? "Database was already empty"
					: `Database reset: ${result.droppedTables} table${result.droppedTables === 1 ? "" : "s"} dropped`,
			);
		} catch (error) {
			toast.error(
				error instanceof Error ? error.message : "Failed to reset database",
			);
		}
	};

	return (
		<div className="space-y-6">
			<Card>
				<CardHeader>
					<CardTitle>Database</CardTitle>
					<CardDescription>
						Settings for <code className="font-mono">{props.databaseName}</code>
					</CardDescription>
				</CardHeader>
				<CardContent className="text-sm text-muted-foreground">
					{props.mode === "project" ? (
						<span>
							Binding:{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono">
								{props.bindingName}
							</code>
						</span>
					) : (
						<span>
							Database ID:{" "}
							<code className="rounded bg-muted px-1.5 py-0.5 font-mono">
								{props.databaseId}
							</code>
						</span>
					)}
				</CardContent>
			</Card>

			<Card className="border-destructive/40">
				<CardHeader>
					<CardTitle className="text-destructive">Danger Zone</CardTitle>
					<CardDescription>
						Irreversible and destructive actions
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<div className="rounded-md border border-destructive/20 bg-destructive/5 p-4">
						<div className="flex items-start gap-3">
							<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
							<div>
								<h4 className="text-sm font-medium text-destructive">
									Reset database
								</h4>
								<p className="mt-1 text-sm text-muted-foreground">
									Drops every table, view, index and trigger in{" "}
									<code className="font-mono">{props.databaseName}</code>. All
									data is permanently deleted and cannot be recovered without a
									backup.
								</p>
								{!canReset && (
									<p className="mt-2 text-sm text-muted-foreground">
										Only organization owners and admins can reset a database.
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
							disabled={!canReset || resetMutation.isPending}
						>
							Reset Database
						</Button>
						<DialogContent>
							<DialogHeader>
								<DialogTitle>Reset {props.databaseName}?</DialogTitle>
								<DialogDescription>
									This permanently deletes every table and all data in this
									database. This action cannot be undone.
								</DialogDescription>
							</DialogHeader>
							<div className="space-y-2">
								<Label htmlFor="reset-confirmation">
									Type <span className="font-mono">{CONFIRMATION_WORD}</span> to
									confirm
								</Label>
								<Input
									id="reset-confirmation"
									value={confirmation}
									onChange={(event) => setConfirmation(event.target.value)}
									placeholder={CONFIRMATION_WORD}
									autoComplete="off"
								/>
							</div>
							<DialogFooter>
								<Button
									variant="outline"
									onClick={() => setDialogOpen(false)}
									disabled={resetMutation.isPending}
								>
									Cancel
								</Button>
								<Button
									variant="destructive"
									onClick={() => void handleReset()}
									disabled={
										confirmation !== CONFIRMATION_WORD ||
										resetMutation.isPending
									}
								>
									{resetMutation.isPending ? "Resetting..." : "Reset Database"}
								</Button>
							</DialogFooter>
						</DialogContent>
					</Dialog>

					{props.mode === "org" && (
						<DeleteDatabaseSection
							orgId={props.orgId}
							databaseId={props.databaseId}
							databaseName={props.databaseName}
							canDelete={canReset}
							onDeleted={props.onDeleted}
						/>
					)}
				</CardContent>
			</Card>
		</div>
	);
}
