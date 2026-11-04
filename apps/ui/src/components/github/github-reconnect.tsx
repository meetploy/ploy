"use client";

import { ExternalLink, Github, Loader2 } from "lucide-react";
import { useState } from "react";

import { toast } from "@/components/ui/use-toast";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";
import { toAbsoluteCallbackUrl } from "@/lib/safe-callback-url";

import { Button } from "@meetploy/storybook";

interface GitHubReconnectActionsProps {
	/**
	 * Where GitHub sends the user back to. Defaults to the current page so a
	 * failed deployment can be retried right after reconnecting.
	 */
	callbackUrl?: string;
	className?: string;
	accountActionLabel?: string;
	showAppAction?: boolean;
}

/**
 * Lets the user repair a broken GitHub connection themselves: re-run the OAuth
 * flow to replace an expired or revoked access token, or (re)install the GitHub
 * App when a repository moved to another account or organization.
 */
export function GitHubReconnectActions({
	callbackUrl,
	className,
	accountActionLabel = "Reconnect GitHub",
	showAppAction = true,
}: GitHubReconnectActionsProps) {
	const { linkSocial } = useAuth();
	const config = useAppConfig();
	const [isReconnecting, setIsReconnecting] = useState(false);

	const handleReconnect = async () => {
		setIsReconnecting(true);
		try {
			const { error } = await linkSocial({
				provider: "github",
				callbackURL: callbackUrl
					? toAbsoluteCallbackUrl(callbackUrl, window.location.origin)
					: window.location.href,
			});
			if (error) {
				throw new Error(
					error.message ?? "Failed to reconnect your GitHub account",
				);
			}
		} catch (error: unknown) {
			setIsReconnecting(false);
			toast({
				title:
					(error as Error)?.message ??
					"Failed to reconnect your GitHub account",
				variant: "destructive",
			});
		}
	};

	return (
		<div className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}>
			<Button
				size="sm"
				className="h-8 text-xs"
				disabled={isReconnecting}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					void handleReconnect();
				}}
			>
				{isReconnecting ? (
					<Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
				) : (
					<Github className="h-3 w-3 mr-1.5" />
				)}
				{accountActionLabel}
			</Button>
			{showAppAction && (
				<Button
					variant="outline"
					size="sm"
					className="h-8 text-xs"
					render={
						<a
							href={`https://github.com/apps/${config.githubAppName}/installations/new`}
							target="_blank"
							rel="noopener noreferrer"
							onClick={(e) => {
								e.stopPropagation();
							}}
						/>
					}
				>
					<ExternalLink className="h-3 w-3 mr-1.5" />
					Configure GitHub App
				</Button>
			)}
		</div>
	);
}
