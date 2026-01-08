"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Github } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { usePostHog } from "posthog-js/react";
import { useState, useEffect } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { useUser } from "@/hooks/useUser";
import { useAuth } from "@/lib/auth-client";
import { Button } from "@/lib/components/button";
import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/lib/components/form";
import { Input } from "@/lib/components/input";
import { toast } from "@/lib/components/use-toast";
import { useAppConfig } from "@/lib/config";

const loginFormSchema = z.object({
	email: z.string().email({ message: "Please enter a valid email address" }),
	password: z.string().min(1, { message: "Password is required" }),
});

// Session storage keys for cross-domain auth
const CROSS_DOMAIN_REDIRECT_URI_KEY = "ploy_cross_domain_redirect_uri";
const CROSS_DOMAIN_STATE_KEY = "ploy_cross_domain_state";

export default function Login() {
	const posthog = usePostHog();
	const searchParams = useSearchParams();
	const [isLoading, setIsLoading] = useState(false);
	const [isGitHubLoading, setIsGitHubLoading] = useState(false);
	const { signIn } = useAuth();
	const config = useAppConfig();

	// Check for cross-domain auth params
	const redirectUri = searchParams.get("redirect_uri");
	const state = searchParams.get("state");
	const returnTo = searchParams.get("return_to");

	// Store cross-domain params in sessionStorage
	useEffect(() => {
		if (redirectUri && state) {
			sessionStorage.setItem(CROSS_DOMAIN_REDIRECT_URI_KEY, redirectUri);
			sessionStorage.setItem(CROSS_DOMAIN_STATE_KEY, state);
		}
	}, [redirectUri, state]);

	// Custom redirect handler for cross-domain auth
	const handleAuthSuccess = () => {
		const storedRedirectUri = sessionStorage.getItem(
			CROSS_DOMAIN_REDIRECT_URI_KEY,
		);
		const storedState = sessionStorage.getItem(CROSS_DOMAIN_STATE_KEY);

		if (storedRedirectUri && storedState) {
			// Clear stored params
			sessionStorage.removeItem(CROSS_DOMAIN_REDIRECT_URI_KEY);
			sessionStorage.removeItem(CROSS_DOMAIN_STATE_KEY);

			// Redirect to cross-domain authorize endpoint
			const authorizeUrl = `${config.apiUrl}/auth/cross-domain/authorize?redirect_uri=${encodeURIComponent(storedRedirectUri)}&state=${encodeURIComponent(storedState)}`;
			window.location.href = authorizeUrl;
			return true;
		}

		if (returnTo) {
			// Handle return_to from the authorize endpoint redirect
			window.location.href = `${config.apiUrl}${returnTo}`;
			return true;
		}

		return false;
	};

	// Redirect to dashboard if already authenticated
	const { user } = useUser({
		redirectTo: "/dashboard",
		redirectWhen: "authenticated",
		checkOnboarding: true,
	});

	// If user is already authenticated and has cross-domain params, redirect
	useEffect(() => {
		if (user && (redirectUri || returnTo)) {
			handleAuthSuccess();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [user, redirectUri, returnTo]);

	useEffect(() => {
		posthog.capture("page_viewed_login");
	}, [posthog]);

	const form = useForm<z.infer<typeof loginFormSchema>>({
		resolver: zodResolver(loginFormSchema),
		defaultValues: {
			email: "",
			password: "",
		},
	});

	async function handleEmailSignIn(values: z.infer<typeof loginFormSchema>) {
		setIsLoading(true);
		try {
			const result = await signIn.email({
				email: values.email,
				password: values.password,
				callbackURL: config.authCallbackUrl,
			});

			if (result.error) {
				toast({
					title: result.error.message || "Invalid email or password",
					variant: "destructive",
				});
			} else {
				posthog.capture("user_logged_in", { method: "email" });
				// Handle cross-domain redirect if applicable
				if (!handleAuthSuccess()) {
					// Default redirect handled by useUser hook
				}
			}
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to sign in",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	}

	async function handleGitHubSignIn() {
		setIsGitHubLoading(true);
		try {
			// For GitHub OAuth, we need to set a callback URL that will handle cross-domain redirect
			// The OAuth callback will redirect back to this page, then handleAuthSuccess will be called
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
			setIsGitHubLoading(false);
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
						Sign in to your account
					</p>
				</div>

				<Form {...form}>
					<form
						onSubmit={form.handleSubmit(handleEmailSignIn)}
						className="space-y-4"
					>
						<FormField
							control={form.control}
							name="email"
							render={({ field }) => (
								<FormItem>
									<FormLabel>Email</FormLabel>
									<FormControl>
										<Input
											type="email"
											placeholder="you@example.com"
											autoComplete="email"
											{...field}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
							name="password"
							render={({ field }) => (
								<FormItem>
									<div className="flex items-center justify-between">
										<FormLabel>Password</FormLabel>
										<Link
											href="/forgot-password"
											className="text-sm text-muted-foreground hover:text-primary underline underline-offset-4"
										>
											Forgot password?
										</Link>
									</div>
									<FormControl>
										<Input
											type="password"
											placeholder="Enter your password"
											autoComplete="current-password"
											{...field}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<Button
							type="submit"
							className="w-full"
							disabled={isLoading || isGitHubLoading}
						>
							{isLoading ? (
								<>
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									Signing in...
								</>
							) : (
								"Sign in"
							)}
						</Button>
					</form>
				</Form>

				<div className="relative">
					<div className="absolute inset-0 flex items-center">
						<span className="w-full border-t" />
					</div>
					<div className="relative flex justify-center text-xs uppercase">
						<span className="bg-background px-2 text-muted-foreground">
							Or continue with
						</span>
					</div>
				</div>

				<Button
					onClick={handleGitHubSignIn}
					variant="outline"
					className="w-full"
					disabled={isLoading || isGitHubLoading}
				>
					{isGitHubLoading ? (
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
