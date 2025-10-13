"use client";

import { Github, Loader2, ExternalLink } from "lucide-react";
import { usePostHog } from "posthog-js/react";
import { useState, useEffect } from "react";

import { useUser } from "@/hooks/useUser";
import { useAuth } from "@/lib/auth-client";
import { Button } from "@/lib/components/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/lib/components/card";
import { toast } from "@/lib/components/use-toast";
import { useAppConfig } from "@/lib/config";

interface GitHubConnectStepProps {
	onComplete?: () => void;
	onSkip?: () => void;
}

export function GitHubConnectStep({
	onComplete,
	onSkip,
}: GitHubConnectStepProps) {
	const [isLoading, setIsLoading] = useState(false);
	const [step, setStep] = useState<"auth" | "app">("auth");
	const { signIn } = useAuth();
	const posthog = usePostHog();
	const { user } = useUser();
	const config = useAppConfig();

	// Check if user is already authenticated with GitHub on component mount
	useEffect(() => {
		// If user exists and has GitHub connection, skip to app installation
		if (user) {
			// TODO: Check if user has GitHub account linked
			// For now, if user exists, we assume they might have GitHub auth
			// This could be enhanced to check for actual GitHub provider in user data
			setStep("app");
		}
	}, [user]);

	const handleConnectGitHub = async () => {
		setIsLoading(true);
		try {
			await signIn.social({
				provider: "github",
				callbackURL: config.authCallbackUrl,
			});
			posthog.capture("github_oauth_connected", { context: "onboarding" });
			setStep("app");
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to connect to GitHub",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	};

	const getGitHubAppInstallUrl = () => {
		// Get GitHub App name from environment
		const githubAppName =
			process.env.NEXT_PUBLIC_GITHUB_APP_NAME || "ploy-test";

		// Use the correct GitHub App installation URL format
		// The target_id would be the GitHub user ID, not our internal user ID
		// For now, we'll use the generic installation URL
		return `https://github.com/apps/${githubAppName}/installations/new`;
	};

	const handleInstallApp = () => {
		posthog.capture("github_app_install_started", { context: "onboarding" });

		const installUrl = getGitHubAppInstallUrl();

		// Open in new window/tab
		window.open(installUrl, "_blank");

		// Continue to next step after a short delay to allow user to complete installation
		setTimeout(() => {
			posthog.capture("github_app_install_completed", {
				context: "onboarding",
			});
			onComplete?.();
		}, 2000);
	};

	const handleSkipAuth = () => {
		posthog.capture("github_connection_skipped", { context: "onboarding" });
		onSkip?.();
	};

	const handleSkipApp = () => {
		posthog.capture("github_app_install_skipped", { context: "onboarding" });
		onComplete?.();
	};

	if (step === "auth") {
		return (
			<div className="space-y-6">
				<div className="text-center space-y-2">
					<h2 className="text-2xl font-semibold">
						Connect your GitHub account
					</h2>
					<p className="text-muted-foreground">
						First, sign in with GitHub to authenticate your account
					</p>
				</div>

				<Card>
					<CardHeader>
						<CardTitle className="flex items-center gap-2">
							<Github className="h-5 w-5" />
							Step 1: GitHub Authentication
						</CardTitle>
						<CardDescription>
							Sign in to your GitHub account to get started
						</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4">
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
								onClick={handleConnectGitHub}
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
								onClick={handleSkipAuth}
								disabled={isLoading}
							>
								Skip for now
							</Button>
						</div>
					</CardContent>
				</Card>
			</div>
		);
	}

	return (
		<div className="space-y-6">
			<div className="text-center space-y-2">
				<h2 className="text-2xl font-semibold">Install the Ploy GitHub App</h2>
				<p className="text-muted-foreground">
					Install our GitHub App to sync repositories and enable automatic
					documentation updates
				</p>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Github className="h-5 w-5" />
						Step 2: Repository Access
					</CardTitle>
					<CardDescription>
						Grant Ploy access to your repositories for documentation syncing
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<div className="space-y-2">
						<p className="text-sm text-muted-foreground">
							The Ploy GitHub App will:
						</p>
						<ul className="text-sm space-y-1 text-muted-foreground">
							<li>• Read your repositories and their .mdx files</li>
							<li>• Sync documentation content automatically</li>
							<li>• Listen for push events to update docs</li>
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
						<Button
							variant="outline"
							onClick={handleSkipApp}
							disabled={isLoading}
						>
							Skip for now
						</Button>
					</div>
				</CardContent>
			</Card>
		</div>
	);
}
