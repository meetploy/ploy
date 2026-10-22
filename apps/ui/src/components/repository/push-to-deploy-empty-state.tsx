"use client";

import { GitBranch } from "lucide-react";

import { PushInstructionsPanel } from "@/components/repository/push-instructions-panel";

export function PushToDeployEmptyState({
	repositoryId,
	defaultBranch,
	projectId,
}: {
	repositoryId: string;
	defaultBranch: string;
	projectId: string;
}) {
	return (
		<div className="space-y-4 py-2">
			<div className="flex items-start gap-3">
				<GitBranch className="mt-0.5 h-5 w-5 text-muted-foreground" />
				<div className="space-y-1">
					<p className="font-medium">Push to deploy</p>
					<p className="text-sm text-muted-foreground">
						This project deploys from a Ploy Git repository. Push your code to
						create the first deployment.
					</p>
				</div>
			</div>
			<PushInstructionsPanel
				repositoryId={repositoryId}
				defaultBranch={defaultBranch}
				projectId={projectId}
			/>
		</div>
	);
}
