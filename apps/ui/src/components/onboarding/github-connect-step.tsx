"use client";

import { Github, Loader2 } from "lucide-react";
import { usePostHog } from "posthog-js/react";
import { useState } from "react";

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

interface GitHubConnectStepProps {
	onComplete?: () => void;
	onSkip?: () => void;
}

export function GitHubConnectStep({
	onComplete,
	onSkip,
}: GitHubConnectStepProps) {
	const [isLoading, setIsLoading] = useState(false);
	const { signIn } = useAuth();
	const posthog = usePostHog();

	const handleConnectGitHub = async () => {
		setIsLoading(true);
		try {
			await signIn.social({
				provider: "github",
				callbackURL: "/dashboard",
			});
			posthog.capture("github_connected", { context: "onboarding" });
			onComplete?.();
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to connect to GitHub",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	};

	const handleSkip = () => {
		posthog.capture("github_connection_skipped", { context: "onboarding" });
		onSkip?.();
	};

	return (
		<div className="space-y-6">
			<div className="text-center space-y-2">
				<h2 className="text-2xl font-semibold">Connect your GitHub account</h2>
				<p className="text-muted-foreground">
					Connect GitHub to sync your repositories and create beautiful
					documentation
				</p>
			</div>

			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Github className="h-5 w-5" />
						GitHub Integration
					</CardTitle>
					<CardDescription>
						Sync your repositories and automatically update documentation when
						you push changes
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-4">
					<div className="space-y-2">
						<p className="text-sm text-muted-foreground">
							With GitHub connected, you can:
						</p>
						<ul className="text-sm space-y-1 text-muted-foreground">
							<li>• Sync .mdx files from your repositories</li>
							<li>• Automatically update documentation on push</li>
							<li>• Browse and select repositories to document</li>
							<li>• Keep your docs in sync with your code</li>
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
									Connect GitHub
								</>
							)}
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
