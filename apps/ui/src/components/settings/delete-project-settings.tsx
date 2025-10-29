"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import * as React from "react";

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
import { Separator } from "@/lib/components/separator";
import { useToast } from "@/lib/components/use-toast";
import { useApi } from "@/lib/fetch-client";

interface DeleteProjectSettingsProps {
	orgId: string;
	projectId: string;
	projectName: string;
}

export function DeleteProjectSettings({
	orgId,
	projectId,
	projectName,
}: DeleteProjectSettingsProps) {
	const { toast } = useToast();
	const queryClient = useQueryClient();
	const router = useRouter();

	const api = useApi();
	const deleteProject = api.useMutation("delete", "/projects/{id}", {
		onSuccess: () => {
			const queryKey = api.queryOptions("get", "/orgs/{id}/projects", {
				params: { path: { id: orgId } },
			}).queryKey;
			void queryClient.invalidateQueries({ queryKey });

			toast({
				title: "Project deleted",
				description: "The project has been successfully deleted.",
			});

			// Redirect to organization dashboard
			router.push(`/dashboard/${orgId}`);
		},
	});

	const handleDeleteProject = async () => {
		try {
			await deleteProject.mutateAsync({
				params: { path: { id: projectId } },
			});
		} catch {
			// Error is handled in onError callback
		}
	};

	return (
		<div className="space-y-4">
			<div>
				<h3 className="text-lg font-medium">Delete Project</h3>
				<p className="text-muted-foreground text-sm">
					Permanently delete this project and all its data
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
								This action cannot be undone
							</h4>
							<p className="text-sm text-muted-foreground mt-1">
								Deleting this project will permanently delete all project
								settings and related deployments, including any live
								deployments.
							</p>
						</div>
					</div>
				</div>

				<AlertDialog>
					<AlertDialogTrigger asChild>
						<Button variant="destructive" disabled={deleteProject.isPending}>
							Delete Project
						</Button>
					</AlertDialogTrigger>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
							<AlertDialogDescription>
								This will permanently delete "{projectName}". This action is
								irreversible.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								onClick={handleDeleteProject}
								disabled={deleteProject.isPending}
								className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
							>
								{deleteProject.isPending ? "Deleting..." : "Delete Project"}
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		</div>
	);
}
