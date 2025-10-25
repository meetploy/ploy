import { Suspense } from "react";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";

import { ArchiveProjectSettingsRsc } from "./_components/archive-project-rsc";
import { CustomDomainsSettingsRsc } from "./_components/custom-domains-rsc";
import { DefaultBranchSettingsRsc } from "./_components/default-branch-settings-rsc";
import { DeploymentUrlSettingsRsc } from "./_components/deployment-url-settings-rsc";

export default async function PreferencesPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 p-4 pt-6 md:p-8">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Preferences</h2>
				</div>
				<div className="space-y-6">
					<Card>
						<CardHeader>
							<CardTitle>Deployment URL</CardTitle>
							<CardDescription>
								Configure the base URL for all deployments in this project
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Suspense fallback={<div>Loading...</div>}>
								<DeploymentUrlSettingsRsc projectId={projectId} />
							</Suspense>
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle>Default Branch</CardTitle>
							<CardDescription>
								Configure the default branch for deployments in this project
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Suspense fallback={<div>Loading...</div>}>
								<DefaultBranchSettingsRsc projectId={projectId} />
							</Suspense>
						</CardContent>
					</Card>

					<Card>
						<CardHeader>
							<CardTitle>Custom Domains</CardTitle>
							<CardDescription>
								Add custom domains to serve your project from your own domain
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Suspense fallback={<div>Loading...</div>}>
								<CustomDomainsSettingsRsc projectId={projectId} orgId={orgId} />
							</Suspense>
						</CardContent>
					</Card>

					<Card className="border-destructive/20">
						<CardHeader>
							<CardTitle className="text-destructive">Danger Zone</CardTitle>
							<CardDescription>
								Irreversible and destructive actions
							</CardDescription>
						</CardHeader>
						<CardContent>
							<Suspense fallback={<div>Loading...</div>}>
								<ArchiveProjectSettingsRsc
									orgId={orgId}
									projectId={projectId}
								/>
							</Suspense>
						</CardContent>
					</Card>
				</div>
			</div>
		</div>
	);
}
