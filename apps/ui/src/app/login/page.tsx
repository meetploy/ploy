"use client";

import { PASSKEY_ERROR_CODES } from "@better-auth/passkey/client";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Github } from "lucide-react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import { useState, useEffect } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod/v4";

import {
	Form,
	FormControl,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/components/ui/form";
import { toast } from "@/components/ui/use-toast";
import { useUser } from "@/hooks/useUser";
import { useAnalytics } from "@/lib/analytics";
import { useAuth, useAuthClient } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";
import { getPrivateDeployment } from "@/lib/deployment-access";

import { getSafeCallbackUrl, toAbsoluteCallbackUrl } from "@meetploy/shared";
import { Button, Input } from "@meetploy/storybook";

const loginFormSchema = z.object({
	email: z.string().email({ message: "Please enter a valid email address" }),
	password: z.string().min(1, { message: "Password is required" }),
});

export default function Login() {
	const { capture } = useAnalytics();
	const [isLoading, setIsLoading] = useState(false);
	const [isGitHubLoading, setIsGitHubLoading] = useState(false);
	const { signIn } = useAuth();
	const authClient = useAuthClient();
	const config = useAppConfig();
	const searchParams = useSearchParams();
	const requestedCallbackUrl = searchParams.get("callbackUrl");
	const callbackUrl = getSafeCallbackUrl(requestedCallbackUrl);
	const privateDeployment = getPrivateDeployment(callbackUrl);
	const router = useRouter();
	const queryClient = useQueryClient();

	// Redirect to dashboard if already authenticated (skip onboarding check for OAuth flow)
	useUser({
		redirectTo: callbackUrl,
		redirectWhen: "authenticated",
		checkOnboarding: !requestedCallbackUrl,
	});

	// Passkey autofill for password managers like 1Password
	useEffect(() => {
		if (!window.PublicKeyCredential) {
			return;
		}
		authClient.signIn
			.passkey({ autoFill: true })
			.then((res) => {
				if (res?.data) {
					queryClient.clear();
					capture("login_completed", { method: "passkey" });
					router.push(callbackUrl);
				} else if (res?.error) {
					// Every failed or aborted browser ceremony reports this message;
					// the user chose not to use a passkey, so don't show an error.
					if (
						res.error.message !== PASSKEY_ERROR_CODES.AUTH_CANCELLED.message
					) {
						toast({
							title: res.error.message || "Passkey authentication failed",
							variant: "destructive",
						});
					}
				}
			})
			.catch(() => {
				// Silently ignore - passkey autofill may not be available
			});
	}, [authClient.signIn, queryClient, capture, router, callbackUrl]);

	const form = useForm<z.infer<typeof loginFormSchema>>({
		resolver: zodResolver(loginFormSchema),
		defaultValues: {
			email: "",
			password: "",
		},
	});

	async function handleEmailSignIn(values: z.infer<typeof loginFormSchema>) {
		setIsLoading(true);
		capture("login_started", { method: "email" });
		try {
			const result = await signIn.email({
				email: values.email,
				password: values.password,
				callbackURL: requestedCallbackUrl
					? toAbsoluteCallbackUrl(callbackUrl, window.location.origin)
					: config.authCallbackUrl,
			});

			if (result.error) {
				capture("login_failed", {
					method: "email",
					error_type: result.error.message ?? "invalid_credentials",
				});
				toast({
					title: result.error.message || "Invalid email or password",
					variant: "destructive",
				});
			} else {
				capture("login_completed", { method: "email" });
			}
		} catch (error: unknown) {
			capture("login_failed", {
				method: "email",
				error_type: (error as Error)?.message || "unknown_error",
			});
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
		capture("login_started", { method: "github" });
		try {
			await signIn.social({
				provider: "github",
				callbackURL: requestedCallbackUrl
					? toAbsoluteCallbackUrl(callbackUrl, window.location.origin)
					: config.authCallbackUrl,
			});
			capture("login_completed", { method: "github" });
		} catch (error: unknown) {
			capture("login_failed", {
				method: "github",
				error_type: (error as Error)?.message || "unknown_error",
			});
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
						{privateDeployment ? "This deployment is private" : "Welcome back"}
					</h1>
					<p className="text-sm text-muted-foreground break-words">
						{privateDeployment
							? `Sign in to Ploy to open ${privateDeployment.host ?? "it"}. Your account must be a member of the organization that owns it.`
							: "Sign in to your account"}
					</p>
				</div>

				<Form {...form}>
					<form
						method="post"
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
											prefetch={true}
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
						prefetch={true}
						href={
							requestedCallbackUrl
								? `/signup?callbackUrl=${encodeURIComponent(callbackUrl)}`
								: "/signup"
						}
						className="hover:text-primary underline underline-offset-4"
					>
						Don&apos;t have an account? Sign up
					</Link>
				</p>
			</div>
		</div>
	);
}
