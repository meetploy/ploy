"use client";

import { PloyProjectCreator } from "@/components/repository/ploy-project-creator";
import { Step } from "@/components/ui/stepper";
import { useEnsureOrganization } from "@/hooks/useEnsureOrganization";

import type { CreatedPloyProject } from "@/components/repository/ploy-project-creator";

export function PloyRepositoryStep({
	onProjectCreated,
	onDone,
}: {
	onProjectCreated: () => void;
	onDone: (created: CreatedPloyProject) => void;
}) {
	const { currentOrganization, ensureOrganization } = useEnsureOrganization();

	return (
		<Step>
			<div className="space-y-6">
				<div className="space-y-2 text-center">
					<h2 className="text-2xl font-semibold">Create your repository</h2>
					<p className="text-muted-foreground">
						Ploy hosts the repository. Push to it and every push deploys.
					</p>
				</div>
				<PloyProjectCreator
					context="onboarding"
					organizationId={currentOrganization?.id}
					resolveOrganization={ensureOrganization}
					onProjectCreated={onProjectCreated}
					onDone={onDone}
					doneLabel="Finish and open project"
				/>
			</div>
		</Step>
	);
}
