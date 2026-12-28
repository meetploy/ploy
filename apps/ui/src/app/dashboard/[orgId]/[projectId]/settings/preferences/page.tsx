import { Suspense } from "react";

import { OrganizationManagerOnly } from "@/components/dashboard/organization-manager-only";

import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

import { DeleteProjectSettingsRsc } from "./_components/archive-project-rsc";
import { BaseDirectorySettingsRsc } from "./_components/base-directory-settings-rsc";
import { BuildCommandSettingsRsc } from "./_components/build-command-settings-rsc";
import { DeployRulesSettingsRsc } from "./_components/deploy-rules-settings-rsc";
import { DeploymentProtectionSettingsRsc } from "./_components/deployment-protection-settings-rsc";
import { DeploymentUrlSettingsRsc } from "./_components/deployment-url-settings-rsc";
import { MoveProjectSettingsRsc } from "./_components/move-project-rsc";
import { ProjectKindSettingsRsc } from "./_components/project-kind-settings-rsc";
import { ProjectNameSettingsRsc } from "./_components/project-name-settings-rsc";
import { RequestLogsCardRsc } from "./_components/request-logs-card-rsc";

export default async function PreferencesPage({
	params,
}: {
	params: Promise<{ orgId: string; projectId: string }>;
}) {
	const { orgId, projectId } = await params;

	return (
		<div className="flex flex-col">
			<div className="flex-1 space-y-4 pt-6">
				<div className="flex items-center justify-between">
					<h2 className="text-3xl font-bold tracking-tight">Preferences</h2>
				</div>
				<Suspense fallback={null}>
					<RequestLogsCardRsc orgId={orgId} projectId={projectId} />
				</Suspense>
				<OrganizationManagerOnly>
					<div className="space-y-6">
						<Card>
							<CardHeader>
								<CardTitle>Project Name</CardTitle>
								<CardDescription>
									Change the display name of your project
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<ProjectNameSettingsRsc projectId={projectId} />
								</Suspense>
							</CardContent>
						</Card>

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

						<Card id="deployment-protection" className="scroll-mt-20">
							<CardHeader>
								<CardTitle>Deployment Protection</CardTitle>
								<CardDescription>
									Require signing in with Ploy to open this project&apos;s
									deployments
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<DeploymentProtectionSettingsRsc projectId={projectId} />
								</Suspense>
							</CardContent>
						</Card>

						<Card>
							<CardHeader>
								<CardTitle>Base Directories</CardTitle>
								<CardDescription>
									Configure the base directories for builds and installs in this
									project
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<BaseDirectorySettingsRsc projectId={projectId} />
								</Suspense>
							</CardContent>
						</Card>

						<Card>
							<CardHeader>
								<CardTitle>Build Command</CardTitle>
								<CardDescription>
									Configure a custom build command
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<BuildCommandSettingsRsc projectId={projectId} />
								</Suspense>
							</CardContent>
						</Card>

						<Card>
							<CardHeader>
								<CardTitle>Deploy Rules</CardTitle>
								<CardDescription>
									Skip deployments for specific branches or commit messages
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<DeployRulesSettingsRsc projectId={projectId} />
								</Suspense>
							</CardContent>
						</Card>

						<Card>
							<CardHeader>
								<CardTitle>Project Kind</CardTitle>
								<CardDescription>
									Choose whether this project is static or dynamic
								</CardDescription>
							</CardHeader>
							<CardContent>
								<Suspense fallback={<div>Loading...</div>}>
									<ProjectKindSettingsRsc projectId={projectId} />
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
							<CardContent className="space-y-8">
								<Suspense fallback={<div>Loading...</div>}>
									<MoveProjectSettingsRsc orgId={orgId} projectId={projectId} />
								</Suspense>
								<Suspense fallback={<div>Loading...</div>}>
									<DeleteProjectSettingsRsc
										orgId={orgId}
										projectId={projectId}
									/>
								</Suspense>
							</CardContent>
						</Card>
					</div>
				</OrganizationManagerOnly>
			</div>
		</div>
	);
}
