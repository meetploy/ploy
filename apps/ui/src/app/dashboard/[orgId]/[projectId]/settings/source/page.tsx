import { Suspense } from "react";

import { DefaultBranchSettingsRsc } from "@/app/dashboard/[orgId]/[projectId]/settings/preferences/_components/default-branch-settings-rsc";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

import { SourceSettings } from "./_components/source-settings";

export default async function SourcePage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Source</h2>
				</div>
				<SourceSettings
					orgId={orgId}
					projectId={projectId}
					defaultBranchCard={
						<Card>
							<CardHeader>
								<CardTitle>Default Branch</CardTitle>
								<CardDescription>
									Pushes to this branch deploy to production
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<DefaultBranchSettingsRsc projectId={projectId} />
								</Suspense>
							</CardContent>
						</Card>
					}
				/>
			</div>
		</div>
	);
}
