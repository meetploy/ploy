"use client";

import { Github, Loader2, ExternalLink, CheckCircle } from "lucide-react";
import { useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";

import {
	Button,
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@meetploy/storybook";

interface GitHubConnectStepProps {
	onComplete?: () => void;
	onSkip?: () => void;
	showAuthOnly?: boolean;
}

export function GitHubConnectStep({
	onComplete,
	onSkip,
	showAuthOnly = false,
}: GitHubConnectStepProps) {
	const [isLoading, setIsLoading] = useState(false);
	const { linkSocial } = useAuth();
	const { capture } = useAnalytics();
	const { user } = useUser();
	const config = useAppConfig();

	const handleConnectGitHub = async () => {
		setIsLoading(true);
		try {
			const { error } = await linkSocial({
				provider: "github",
				callbackURL: config.authCallbackUrl,
			});
			if (error) {
				throw new Error(error.message ?? "Failed to connect to GitHub");
			}
			capture("github_oauth_connected", { context: "onboarding" });
			onComplete?.();
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message ?? "Failed to connect to GitHub",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	};

	const getGitHubAppInstallUrl = () => {
		// Use the correct GitHub App installation URL format
		// The target_id would be the GitHub user ID, not our internal user ID
		// For now, we'll use the generic installation URL
		return `https://github.com/apps/${config.githubAppName}/installations/new`;
	};

	const handleInstallApp = () => {
		capture("github_app_install_started", { context: "onboarding" });

		const installUrl = getGitHubAppInstallUrl();

		// Open in new window/tab
		window.open(installUrl, "_blank");

		// Continue to next step after a short delay to allow user to complete installation
		setTimeout(() => {
			capture("github_app_install_completed", {
				context: "onboarding",
			});
			onComplete?.();
		}, 2000);
	};

	const handleSkip = () => {
		capture("onboarding_step_skipped", {
			step_number: showAuthOnly ? 1 : 2,
			step_name: showAuthOnly ? "github-auth" : "github-app",
			context: "onboarding",
		});
		onSkip?.();
	};

	// Show GitHub OAuth authentication step
	if (showAuthOnly) {
		const isAlreadyConnected = user?.hasGitHubAccount;

		return (
			<div className="space-y-6">
				<div className="text-center space-y-2">
					<h2 className="text-2xl font-semibold">
						Connect your GitHub account
					</h2>
					<p className="text-muted-foreground">
						Sign in with GitHub to authenticate your account
					</p>
				</div>

				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Github className="h-5 w-5" />
							GitHub Authentication
						</CardTitle>
						<CardDescription>
							{isAlreadyConnected
								? "Your GitHub account is connected"
								: "Sign in to your GitHub account to get started"}
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
						{isAlreadyConnected ? (
							<div className="space-y-4">
								<div className="flex items-center gap-2 p-4 bg-green-50 dark:bg-green-950 rounded-lg border border-green-200 dark:border-green-800">
									<CheckCircle className="h-5 w-5 text-green-600 dark:text-green-400" />
									<p className="text-sm text-green-900 dark:text-green-100">
										GitHub account successfully connected
									</p>
								</div>
								<Button onClick={onComplete} className="w-full">
									Continue
								</Button>
							</div>
						) : (
							<>
								<div className="space-y-2">
									<p className="text-sm text-muted-foreground">
										This will allow Ploy to:
									</p>
									<ul className="text-sm space-y-1 text-muted-foreground">
										<li>• Verify your GitHub identity</li>
										<li>• Access your basic profile information</li>
										<li>• Prepare for repository integration</li>
									</ul>
								</div>

								<div className="flex gap-3">
									<Button
										onClick={() => void handleConnectGitHub()}
										className="flex-1"
										disabled={isLoading}
									>
										{isLoading ? (
											<>
												<Loader2 className="mr-2 h-4 w-4 animate-spin" />
												Connecting...
											</>
										) : (
											<>
												<Github className="mr-2 h-4 w-4" />
												Sign in with GitHub
											</>
										)}
									</Button>
									<Button
										variant="outline"
										onClick={handleSkip}
										disabled={isLoading}
									>
										Skip for now
									</Button>
								</div>
							</>
						)}
					</CardContent>
				</Card>
			</div>
		);
	}

	// Show GitHub App installation step
	return (
		<div className="space-y-6">
			<div className="text-center space-y-2">
				<h2 className="text-2xl font-semibold">Install the Ploy GitHub App</h2>
				<p className="text-muted-foreground">
					Install our GitHub App to sync repositories and enable automatic
					deployments
				</p>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Github className="h-5 w-5" />
						Repository Access
					</CardTitle>
					<CardDescription>
						Grant Ploy access to your repositories for deployments
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<div className="space-y-2">
						<p className="text-sm text-muted-foreground">
							The Ploy GitHub App will:
						</p>
						<ul className="text-sm space-y-1 text-muted-foreground">
							<li>• Read your repositories and their content</li>
							<li>• Deploy your code automatically</li>
							<li>• Listen for push events to trigger new deployments</li>
							<li>
								• Only access repositories you specifically grant access to
							</li>
						</ul>
					</div>

					<div className="p-4 bg-muted rounded-lg">
						<p className="text-sm text-muted-foreground">
							<strong>Note:</strong> You can choose which repositories to grant
							access to during installation. You can modify these permissions
							anytime in your GitHub settings.
						</p>
					</div>

					<div className="flex gap-3">
						<Button
							onClick={handleInstallApp}
							className="flex-1"
							disabled={isLoading}
						>
							<ExternalLink className="mr-2 h-4 w-4" />
							Install GitHub App
						</Button>
						<Button variant="outline" onClick={handleSkip} disabled={isLoading}>
							Skip for now
						</Button>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
