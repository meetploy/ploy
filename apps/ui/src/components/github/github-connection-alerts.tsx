"use client";

import { AlertTriangle, Github } from "lucide-react";

import { GitHubReconnectActions } from "@/components/github/github-reconnect";
import { useAppConfig } from "@/lib/config";
import { useApi } from "@/lib/fetch-client";

import {
	Alert,
	AlertDescription,
	AlertTitle,
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

interface GitHubConnectionAlertsProps {
	repositoryId: string | null | undefined;
	repositoryStatus?: string | null;
	/** Ploy Git repositories have no GitHub connection to check. */
	repositoryProvider?: string | null;
	/** Server-rendered value used until the client query resolves. */
	initialHasInstallation?: boolean | null;
	className?: string;
}

/**
 * Warns about a broken GitHub connection before a deployment runs into it:
 * a missing, deleted or suspended GitHub App installation, a repository that
 * lost access, or an access token GitHub no longer accepts.
 */
export function GitHubConnectionAlerts({
	repositoryId,
	repositoryStatus,
	repositoryProvider,
	initialHasInstallation = null,
	className,
}: GitHubConnectionAlertsProps) {
	const isPloy = repositoryProvider === "ploy";
	const api = useApi();
	const config = useAppConfig();

	const { data } = api.useQuery(
		"get",
		"/repositories/{repositoryId}/installation",
		{
			params: {
				path: {
					repositoryId: repositoryId ?? "",
				},
			},
		},
		{
			enabled: !!repositoryId && !isPloy,
			staleTime: 60_000,
		},
	);

	const hasInstallation = data?.hasInstallation ?? initialHasInstallation;
	const installationDeleted = data?.installation?.deleted ?? false;
	const installationSuspended = data?.installation?.suspended ?? false;
	const needsReconnect = data?.accountStatus === "reconnect_required";
	const installUrl = `https://github.com/apps/${config.githubAppName}/installations/new`;

	if (!repositoryId || isPloy || data?.provider === "ploy") {
		return null;
	}

	const hasAlert =
		hasInstallation === false ||
		installationDeleted ||
		installationSuspended ||
		needsReconnect ||
		(repositoryStatus === "removed" && data?.installationActive !== true);

	if (!hasAlert) {
		return null;
	}

	return (
		<div className={`space-y-4 ${className ?? ""}`}>
			{needsReconnect && (
				<Alert variant="destructive">
					<AlertTriangle className="h-4 w-4" />
					<AlertTitle>GitHub Account Needs Reconnecting</AlertTitle>
					<AlertDescription className="space-y-3">
						<p>
							GitHub no longer accepts the stored access token, so deployments
							cannot read this repository. Reconnect your GitHub account to
							restore access.
						</p>
						<GitHubReconnectActions />
					</AlertDescription>
				</Alert>
			)}

			{hasInstallation === false && (
				<Card className="border-yellow-500/50 dark:bg-yellow-950/20 bg-yellow-50/50">
					<CardHeader>
						<CardTitle className="flex items-center gap-2 text-yellow-600 dark:text-yellow-400">
							<AlertTriangle className="h-5 w-5" />
							GitHub App Installation Required
						</CardTitle>
						<CardDescription className="text-yellow-800 dark:text-yellow-200">
							To enable automatic syncing, you need to install the Ploy GitHub
							App on this repository.
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						<div className="text-sm text-yellow-800 dark:text-yellow-200">
							<p className="mb-2">The GitHub App allows Ploy to:</p>
							<ul className="list-disc list-inside space-y-1">
								<li>Automatically sync your files</li>
								<li>Trigger builds when you push changes</li>
								<li>Monitor repository events for updates</li>
							</ul>
						</div>
						<Button
							render={
								<a
									href={installUrl}
									target="_blank"
									rel="noopener noreferrer"
								/>
							}
						>
							<Github className="mr-2 h-4 w-4" />
							Install GitHub App
						</Button>
					</CardContent>
				</Card>
			)}

			{installationDeleted && (
				<Alert variant="destructive">
					<AlertTriangle className="h-4 w-4" />
					<AlertTitle>GitHub App Installation Deleted</AlertTitle>
					<AlertDescription>
						The GitHub App installation for this repository has been deleted. To
						resume automatic syncing and deployments, please reinstall the app
						in your{" "}
						<a
							href={installUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="underline"
						>
							GitHub settings
						</a>
						.
					</AlertDescription>
				</Alert>
			)}

			{installationSuspended && (
				<Alert variant="destructive">
					<AlertTriangle className="h-4 w-4" />
					<AlertTitle>GitHub App Installation Suspended</AlertTitle>
					<AlertDescription>
						The GitHub App installation for this repository is suspended, so
						Ploy cannot access your code. Unsuspend it in your{" "}
						<a
							href="https://github.com/settings/installations"
							target="_blank"
							rel="noopener noreferrer"
							className="underline"
						>
							GitHub settings
						</a>{" "}
						to resume deployments.
					</AlertDescription>
				</Alert>
			)}

			{repositoryStatus === "removed" && data?.installationActive !== true && (
				<Alert variant="destructive">
					<AlertTriangle className="h-4 w-4" />
					<AlertTitle>Repository Access Removed</AlertTitle>
					<AlertDescription>
						This repository has been removed from your GitHub App installation.
						Updates will no longer be synced. This also happens when a
						repository moves to another account or organization — reinstall the
						app for the new owner in your{" "}
						<a
							href={installUrl}
							target="_blank"
							rel="noopener noreferrer"
							className="underline"
						>
							GitHub settings
						</a>{" "}
						to resume syncing.
					</AlertDescription>
				</Alert>
			)}
		</div>
	);
}
