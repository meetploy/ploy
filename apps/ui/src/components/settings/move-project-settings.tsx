"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";

import { useAnalytics } from "@/lib/analytics";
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
			toast.error(
				error instanceof Error ? error.message : "Failed to move project",
			);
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
								Databases and other bindings are not moved
							</h4>
							<p className="text-sm text-muted-foreground mt-1">
								Bindings such as databases, queues, workflows, caches, and file
								storage belong to the current organization and will not be
								moved. New, empty bindings will be created in the target
								organization the next time they are used. Existing data stays in
								the current organization and is not migrated.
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
								target organization. Bindings such as databases, queues,
								workflows, caches, and file storage will not be moved — they
								will be created fresh in the target organization, and existing
								data stays in the current organization.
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
