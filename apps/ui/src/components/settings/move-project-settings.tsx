"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";

import { useAnalytics } from "@/lib/analytics";
import { errorMessage } from "@/lib/error-message";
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
	AlertDialogTrigger,
	Button,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Separator,
} from "@meetploy/storybook";

import type { Organization } from "@/lib/types";

interface MoveProjectSettingsProps {
	orgId: string;
	projectId: string;
	projectName: string;
	organizations: Organization[];
}

export function MoveProjectSettings({
	orgId,
	projectId,
	projectName,
	organizations,
}: MoveProjectSettingsProps) {
	const queryClient = useQueryClient();
	const router = useRouter();
	const [targetOrgId, setTargetOrgId] = React.useState<string>("");

	const api = useApi();
	const { capture } = useAnalytics();
	const moveProject = api.useMutation("patch", "/projects/{id}/move");

	const targetOrg = organizations.find((o) => o.id === targetOrgId);

	const handleMoveProject = async () => {
		if (!targetOrgId) {
			return;
		}

		try {
			await moveProject.mutateAsync({
				params: { path: { id: projectId } },
				body: { organizationId: targetOrgId },
			});

			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/orgs/{id}/projects", {
					params: { path: { id: orgId } },
				}).queryKey,
			});
			void queryClient.invalidateQueries({
				queryKey: api.queryOptions("get", "/orgs/{id}/projects", {
					params: { path: { id: targetOrgId } },
				}).queryKey,
			});

			capture("project_moved", { project_id: projectId });
			toast.success("Project moved successfully");

			router.push(`/dashboard/${targetOrgId}/${projectId}`);
		} catch (error) {
			toast.error("Project was not moved", {
				description: errorMessage(error, "Failed to move project"),
			});
		}
	};

	return (
		<div className="space-y-4">
			<div>
				<h3 className="text-lg font-medium">Move Project</h3>
				<p className="text-muted-foreground text-sm">
					Move this project to another organization you belong to
				</p>
				<p className="text-muted-foreground text-sm mt-1">
					Project: {projectName}
				</p>
			</div>

			<Separator />

			<div className="space-y-4">
				<div className="rounded-md border border-destructive/20 bg-destructive/5 p-4">
					<div className="space-y-3">
						<div>
							<h4 className="text-sm font-medium text-destructive">
								This affects who can access the project
							</h4>
							<p className="text-sm text-muted-foreground mt-1">
								Moving this project transfers it and all of its deployments to
								the selected organization. Members of the current organization
								will lose access unless they are also members of the target
								organization.
							</p>
						</div>
						<div>
							<h4 className="text-sm font-medium text-destructive">
								Projects with their own data cannot be moved
							</h4>
							<p className="text-sm text-muted-foreground mt-1">
								Databases, sign-in, state, queues, workflows, timers, caches,
								and file storage belong to the current organization, and their
								data stays there. If this project uses any of them, create a new
								project in the other organization instead. It starts without
								this data. Code in a Ploy Git repository has to be copied to a
								repository of that organization first.
							</p>
							<p className="text-sm text-muted-foreground mt-2">
								To move this project without the data, remove these sections and
								agentSDK from ploy.yaml and deploy the production branch. Keep
								ploy.yaml with its other settings, such as its kind. For
								databases, remove their migration files in the same change, or
								the deployment fails and the running version loses its database.
								Removing sign-in permanently deletes its settings, its signing
								secret, and the social login credentials. Messages, workflow
								runs, and timers that are still waiting are not cancelled. They
								may run later if you add these sections again.
							</p>
						</div>
					</div>
				</div>

				<div className="space-y-2 max-w-sm">
					<Select
						value={targetOrgId}
						onValueChange={setTargetOrgId}
						disabled={moveProject.isPending || organizations.length === 0}
					>
						<SelectTrigger className="w-full">
							<SelectValue
								placeholder={
									organizations.length === 0
										? "No other organizations available"
										: "Select target organization"
								}
							/>
						</SelectTrigger>
						<SelectContent>
							{organizations.map((org) => (
								<SelectItem key={org.id} value={org.id}>
									{org.name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>

				{moveProject.error ? (
					<p role="alert" className="text-sm text-destructive">
						{errorMessage(moveProject.error, "Failed to move project")}
					</p>
				) : null}

				<AlertDialog>
					<AlertDialogTrigger
						render={
							<Button
								variant="destructive"
								disabled={moveProject.isPending || !targetOrgId}
							/>
						}
					>
						Move Project
					</AlertDialogTrigger>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Move this project?</AlertDialogTitle>
							<AlertDialogDescription>
								This will move "{projectName}"
								{targetOrg ? ` to "${targetOrg.name}"` : ""}. Members of the
								current organization will lose access unless they belong to the
								target organization. A project that uses databases, state,
								queues, or other data of the current organization is not moved.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								onClick={() => void handleMoveProject()}
								disabled={moveProject.isPending}
								className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
							>
								{moveProject.isPending ? "Moving..." : "Move Project"}
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		</div>
	);
}
