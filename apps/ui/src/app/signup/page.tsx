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

const inviteCodeFormSchema = z.object({
	inviteCode: z.string().min(1, { message: "Invite code is required" }),
});

export default function Signup() {
	const searchParams = useSearchParams();
	const posthog = usePostHog();
	const [isLoading, setIsLoading] = useState(false);
	const [hasValidInviteCode, setHasValidInviteCode] = useState(false);
	const { signIn } = useAuth();
	const config = useAppConfig();

	// Redirect to dashboard if already authenticated
	useUser({
		redirectTo: "/dashboard",
		redirectWhen: "authenticated",
		checkOnboarding: true,
	});

	useEffect(() => {
		posthog.capture("page_viewed_signup");
	}, [posthog]);

	const inviteCodeForm = useForm<z.infer<typeof inviteCodeFormSchema>>({
		resolver: zodResolver(inviteCodeFormSchema),
		defaultValues: {
			inviteCode: "",
		},
	});

	useEffect(() => {
		const codeParam = searchParams.get("code");
		if (codeParam) {
			inviteCodeForm.setValue("inviteCode", codeParam);
			void handleInviteCodeSubmit({ inviteCode: codeParam });
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [searchParams]);

	async function handleInviteCodeSubmit(
		values: z.infer<typeof inviteCodeFormSchema>,
	) {
		setIsLoading(true);
		try {
			const response = await fetch(`${config.apiUrl}/invite-codes/validate`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				credentials: "include",
				body: JSON.stringify({ code: values.inviteCode }),
			});

			const data = await response.json();

			if (response.ok && data.valid) {
				setHasValidInviteCode(true);
				toast({
					title: "Invite code accepted",
					description: "You can now proceed to sign up.",
				});
			} else {
				toast({
					title: data.message || "Invalid invite code",
					variant: "destructive",
				});
			}
		} catch {
			toast({
				title: "Failed to validate invite code",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	}

	async function handleGitHubSignUp() {
		setIsLoading(true);
		try {
			await signIn.social({
				provider: "github",
				callbackURL: config.authCallbackUrl,
			});
			posthog.capture("user_signed_up", { method: "github" });
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to sign up with GitHub",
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
						Create an account
					</h1>
					<p className="text-sm text-muted-foreground">
						{hasValidInviteCode
							? "Sign up with GitHub to create your account"
							: "Enter your invite code to get started"}
					</p>
				</div>

				{!hasValidInviteCode ? (
					<Form {...inviteCodeForm}>
						<form
							onSubmit={inviteCodeForm.handleSubmit(handleInviteCodeSubmit)}
							className="space-y-4"
						>
							<FormField
								control={inviteCodeForm.control}
								name="inviteCode"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Invite Code</FormLabel>
										<FormControl>
											<Input
												placeholder="Enter your invite code"
												{...field}
												autoFocus
											/>
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							<Button type="submit" className="w-full" disabled={isLoading}>
								{isLoading ? (
									<>
										<Loader2 className="mr-2 h-4 w-4 animate-spin" />
										Validating...
									</>
								) : (
									"Continue"
								)}
							</Button>
						</form>
					</Form>
				) : (
					<Button
						onClick={handleGitHubSignUp}
						variant="outline"
						className="w-full"
						disabled={isLoading}
					>
						{isLoading ? (
							<>
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
								Signing up with GitHub...
							</>
						) : (
							<>
								<Github className="mr-2 h-4 w-4" />
								Sign up with GitHub
							</>
						)}
					</Button>
				)}

				<p className="px-8 text-center text-sm text-muted-foreground">
					<Link
						href="/login"
						className="hover:text-brand underline underline-offset-4"
					>
						Already have an account? Sign in
					</Link>
				</p>
			</div>
		</div>
	);
}
