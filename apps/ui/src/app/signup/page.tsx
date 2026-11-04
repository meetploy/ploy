"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, Github } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, useState, useEffect } from "react";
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
import { setOrgInvitationCookie } from "@/lib/actions/org-invitation";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";
import {
	getSafeCallbackUrl,
	toAbsoluteCallbackUrl,
} from "@/lib/safe-callback-url";

import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
	Input,
} from "@meetploy/storybook";

const inviteCodeFormSchema = z.object({
	inviteCode: z.string().min(1, { message: "Invite code is required" }),
});

const requestInviteFormSchema = z.object({
	email: z.string().email({ message: "Please enter a valid email address" }),
});

const signupFormSchema = z
	.object({
		name: z.string().min(1, { message: "Name is required" }),
		email: z.string().email({ message: "Please enter a valid email address" }),
		password: z
			.string()
			.min(8, { message: "Password must be at least 8 characters" }),
		confirmPassword: z.string(),
	})
	.refine((data) => data.password === data.confirmPassword, {
		message: "Passwords do not match",
		path: ["confirmPassword"],
	});

export default function Signup() {
	const searchParams = useSearchParams();
	const { capture } = useAnalytics();
	const [isLoading, setIsLoading] = useState(false);
	const [isGitHubLoading, setIsGitHubLoading] = useState(false);
	const [hasValidInviteCode, setHasValidInviteCode] = useState(false);
	const [invitationEmail, setInvitationEmail] = useState<string | null>(null);
	const [isRequestDialogOpen, setIsRequestDialogOpen] = useState(false);
	const [isRequestLoading, setIsRequestLoading] = useState(false);
	const { signIn, signUp } = useAuth();
	const config = useAppConfig();
	const requestedCallbackUrl = searchParams.get("callbackUrl");
	const callbackUrl = getSafeCallbackUrl(requestedCallbackUrl);

	// Redirect to dashboard if already authenticated
	useUser({
		redirectTo: callbackUrl,
		redirectWhen: "authenticated",
		checkOnboarding: !requestedCallbackUrl,
	});

	const inviteCodeForm = useForm<z.infer<typeof inviteCodeFormSchema>>({
		resolver: zodResolver(inviteCodeFormSchema),
		defaultValues: {
			inviteCode: "",
		},
	});

	const signupForm = useForm<z.infer<typeof signupFormSchema>>({
		resolver: zodResolver(signupFormSchema),
		defaultValues: {
			name: "",
			email: "",
			password: "",
			confirmPassword: "",
		},
	});

	const requestInviteForm = useForm<z.infer<typeof requestInviteFormSchema>>({
		resolver: zodResolver(requestInviteFormSchema),
		defaultValues: {
			email: "",
		},
	});

	// Check for invitation token in URL
	useEffect(() => {
		const invitationToken = searchParams.get("invitation");
		if (invitationToken) {
			// Fetch invitation details and set cookie
			void (async () => {
				try {
					const response = await fetch(
						`${config.apiUrl}/invitations/${invitationToken}`,
						{ credentials: "include" },
					);
					if (response.ok) {
						const data = await response.json();
						setInvitationEmail(data.invitation.email);
						signupForm.setValue("email", data.invitation.email);
						// Set cookie for org invitation on server
						await setOrgInvitationCookie(invitationToken);
						setHasValidInviteCode(true);
					}
				} catch (error) {
					console.error("Failed to load invitation details", error);
					// Invitation might be invalid, show feedback and continue with normal signup
					toast({
						variant: "destructive",
						title: "Unable to load invitation",
						description:
							"Your invitation link may be invalid or expired. You can still sign up normally.",
					});
				}
			})();
		}
	}, [searchParams, config.apiUrl, signupForm]);

	useEffect(() => {
		const codeParam = searchParams.get("code");
		if (codeParam && !searchParams.get("invitation")) {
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

	async function handleEmailSignUp(values: z.infer<typeof signupFormSchema>) {
		setIsLoading(true);
		capture("signup_started", {
			method: "email",
			source: searchParams.get("source") ?? "direct",
		});
		try {
			const result = await signUp.email({
				name: values.name,
				email: values.email,
				password: values.password,
				callbackURL: requestedCallbackUrl
					? toAbsoluteCallbackUrl(callbackUrl, window.location.origin)
					: config.authCallbackUrl,
			});

			if (result.error) {
				capture("signup_failed", {
					method: "email",
					error_type: result.error.message ?? "unknown_error",
				});
				toast({
					title: result.error.message || "Failed to create account",
					variant: "destructive",
				});
			} else {
				capture("signup_completed", { method: "email" });
				toast({
					title: "Account created",
					description: "Please check your email to verify your account.",
				});
				// Redirect to dashboard - the useUser hook will handle the redirect
				// but we trigger it immediately for invited users
				if (invitationEmail) {
					window.location.href = callbackUrl;
				}
			}
		} catch (error: unknown) {
			capture("signup_failed", {
				method: "email",
				error_type: (error as Error)?.message || "unknown_error",
			});
			toast({
				title: (error as Error)?.message || "Failed to create account",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	}

	async function handleRequestInvite(
		values: z.infer<typeof requestInviteFormSchema>,
	) {
		setIsRequestLoading(true);
		try {
			const response = await fetch(`${config.apiUrl}/whitelist/request`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				credentials: "include",
				body: JSON.stringify({ email: values.email }),
			});

			const data = await response.json();

			if (response.ok && data.success) {
				toast({
					title: "Request submitted",
					description: data.message,
				});
				setIsRequestDialogOpen(false);
				requestInviteForm.reset();
			} else {
				toast({
					title: data.message || "Failed to submit request",
					variant: "destructive",
				});
			}
		} catch {
			toast({
				title: "Failed to submit request",
				variant: "destructive",
			});
		} finally {
			setIsRequestLoading(false);
		}
	}

	async function handleGitHubSignUp() {
		setIsGitHubLoading(true);
		capture("signup_started", {
			method: "github",
			source: searchParams.get("source") ?? "direct",
		});
		try {
			await signIn.social({
				provider: "github",
				callbackURL: requestedCallbackUrl
					? toAbsoluteCallbackUrl(callbackUrl, window.location.origin)
					: config.authCallbackUrl,
			});
			capture("signup_completed", { method: "github" });
		} catch (error: unknown) {
			capture("signup_failed", {
				method: "github",
				error_type: (error as Error)?.message || "unknown_error",
			});
			toast({
				title: (error as Error)?.message || "Failed to sign up with GitHub",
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
						Create an account
					</h1>
					<p className="text-sm text-muted-foreground">
						{hasValidInviteCode
							? "Enter your details to create your account"
							: "Enter your invite code to get started"}
					</p>
				</div>

				{/* The keys keep React from reconciling the two steps into the same
				    Controller instances, which would leave the first field of the
				    signup form bound to the invite code form. */}
				{!hasValidInviteCode ? (
					<Fragment key="invite-code-step">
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

						<div className="text-center">
							<Dialog
								open={isRequestDialogOpen}
								onOpenChange={setIsRequestDialogOpen}
							>
								<DialogTrigger
									render={
										<Button variant="link" className="text-muted-foreground" />
									}
								>
									Request an invite code
								</DialogTrigger>
								<DialogContent>
									<DialogHeader>
										<DialogTitle>Request an invite code</DialogTitle>
										<DialogDescription>
											Enter your email address and we&apos;ll notify you when an
											invite code is available.
										</DialogDescription>
									</DialogHeader>
									<Form {...requestInviteForm}>
										<form
											onSubmit={requestInviteForm.handleSubmit(
												handleRequestInvite,
											)}
											className="space-y-4"
										>
											<FormField
												control={requestInviteForm.control}
												name="email"
												render={({ field }) => (
													<FormItem>
														<FormLabel>Email</FormLabel>
														<FormControl>
															<Input
																type="email"
																placeholder="you@example.com"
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
												disabled={isRequestLoading}
											>
												{isRequestLoading ? (
													<>
														<Loader2 className="mr-2 h-4 w-4 animate-spin" />
														Submitting...
													</>
												) : (
													"Submit"
												)}
											</Button>
										</form>
									</Form>
								</DialogContent>
							</Dialog>
						</div>
					</Fragment>
				) : (
					<Fragment key="signup-details-step">
						<Form {...signupForm}>
							<form
								onSubmit={signupForm.handleSubmit(handleEmailSignUp)}
								className="space-y-4"
							>
								<FormField
									control={signupForm.control}
									name="name"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Name</FormLabel>
											<FormControl>
												<Input
													placeholder="Your name"
													autoComplete="name"
													{...field}
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
								<FormField
									control={signupForm.control}
									name="email"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Email</FormLabel>
											<FormControl>
												<Input
													type="email"
													placeholder="you@example.com"
													autoComplete="email"
													disabled={!!invitationEmail}
													{...field}
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
								<FormField
									control={signupForm.control}
									name="password"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Password</FormLabel>
											<FormControl>
												<Input
													type="password"
													placeholder="At least 8 characters"
													autoComplete="new-password"
													{...field}
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
								<FormField
									control={signupForm.control}
									name="confirmPassword"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Confirm Password</FormLabel>
											<FormControl>
												<Input
													type="password"
													placeholder="Confirm your password"
													autoComplete="new-password"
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
											Creating account...
										</>
									) : (
										"Create account"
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
							onClick={handleGitHubSignUp}
							variant="outline"
							className="w-full"
							disabled={isLoading || isGitHubLoading}
						>
							{isGitHubLoading ? (
								<Loader2 className="mr-2 h-4 w-4 animate-spin" />
							) : (
								<Github className="mr-2 h-4 w-4" />
							)}
							Sign up with GitHub
						</Button>
					</Fragment>
				)}

				<p className="px-8 text-center text-sm text-muted-foreground">
					<Link
						prefetch={true}
						href={
							requestedCallbackUrl
								? `/login?callbackUrl=${encodeURIComponent(callbackUrl)}`
								: "/login"
						}
						className="hover:text-brand underline underline-offset-4"
					>
						Already have an account? Sign in
					</Link>
				</p>
			</div>
		</div>
	);
}
