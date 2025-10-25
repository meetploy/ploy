"use client";

import { Loader2, Github } from "lucide-react";
import Link from "next/link";
import { usePostHog } from "posthog-js/react";
import { useState, useEffect } from "react";

import { useUser } from "@/hooks/useUser";
import { useAuth } from "@/lib/auth-client";
import { Button } from "@/lib/components/button";
import { toast } from "@/lib/components/use-toast";
import { useAppConfig } from "@/lib/config";

export default function Login() {
	const posthog = usePostHog();
	const [isLoading, setIsLoading] = useState(false);
	const { signIn } = useAuth();
	const config = useAppConfig();

	// Redirect to dashboard if already authenticated
	useUser({
		redirectTo: "/dashboard",
		redirectWhen: "authenticated",
		checkOnboarding: true,
	});

	useEffect(() => {
		posthog.capture("page_viewed_login");
	}, [posthog]);

	async function handleGitHubSignIn() {
		setIsLoading(true);
		try {
			await signIn.social({
				provider: "github",
				callbackURL: config.authCallbackUrl,
			});
			posthog.capture("user_logged_in", { method: "github" });
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to sign in with GitHub",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	}

	return (
		<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
			<div className="mx-auto flex w-full flex-col justify-center space-y-6 sm:w-[350px]">
				<div className="flex flex-col space-y-2 text-center">
					<h1 className="text-2xl font-semibold tracking-tight">
						Welcome back
					</h1>
					<p className="text-sm text-muted-foreground">
						Sign in to your account with GitHub
					</p>
				</div>
				<Button
					onClick={handleGitHubSignIn}
					variant="outline"
					className="w-full"
					disabled={isLoading}
				>
					{isLoading ? (
						<Loader2 className="mr-2 h-4 w-4 animate-spin" />
					) : (
						<Github className="mr-2 h-4 w-4" />
					)}
					Sign in with GitHub
				</Button>
				<p className="px-8 text-center text-sm text-muted-foreground">
					<Link
						href="/signup"
						className="hover:text-primary underline underline-offset-4"
					>
						Don&apos;t have an account? Sign up
					</Link>
				</p>
			</div>
		</div>
	);
}
