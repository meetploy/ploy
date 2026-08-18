"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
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
import { clearLastUsedProjectCookiesAction } from "@/lib/actions/last-used-project";
import { useAnalytics } from "@/lib/analytics";
import { useAuth } from "@/lib/auth-client";
import { useAppConfig } from "@/lib/config";
import { getSafeCallbackUrl } from "@/lib/safe-callback-url";

import { Button, Input } from "@meetploy/storybook";

const formSchema = z.object({
	inviteCode: z.string().min(1, { message: "Invite code is required" }),
});

export default function InvitePage() {
	const queryClient = useQueryClient();
	const router = useRouter();
	const searchParams = useSearchParams();
	const callbackUrl = getSafeCallbackUrl(searchParams.get("callbackUrl"));
	const { capture, reset } = useAnalytics();
	const [isLoading, setIsLoading] = useState(false);
	const config = useAppConfig();
	const { signOut } = useAuth();

	const { user, isLoading: userLoading } = useUser({
		redirectTo: `/login?callbackUrl=${encodeURIComponent(callbackUrl)}`,
		redirectWhen: "unauthenticated",
	});

	// Redirect to dashboard if user already has an organization
	useEffect(() => {
		if (user?.hasOrganization) {
			router.push(callbackUrl);
		}
	}, [callbackUrl, user, router]);

	const form = useForm<z.infer<typeof formSchema>>({
		resolver: zodResolver(formSchema),
		defaultValues: {
			inviteCode: "",
		},
	});

	async function onSubmit(values: z.infer<typeof formSchema>) {
		setIsLoading(true);
		try {
			// Validate the invite code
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
				toast({
					title: "Invite code accepted",
					description: "Setting up your account...",
				});

				// Clear query cache to ensure fresh data on next load
				queryClient.clear();

				// Full page reload to fetch fresh user data with updated organization
				window.location.href = callbackUrl;
			} else {
				toast({
					title: data.message || "Invalid invite code",
					variant: "destructive",
				});
				setIsLoading(false);
			}
		} catch {
			toast({
				title: "Failed to validate invite code",
				variant: "destructive",
			});
			setIsLoading(false);
		}
	}

	async function handleLogout() {
		capture("logout_completed", { location: "invite" });
		reset();

		// Clear last used project cookies before signing out
		try {
			await clearLastUsedProjectCookiesAction();
		} catch (error) {
			console.error("Failed to clear last used project cookies:", error);
		}

		await signOut({
			fetchOptions: {
				onSuccess: () => {
					queryClient.clear();
					router.push("/login");
				},
			},
		});
	}

	if (userLoading) {
		return (
			<div className="flex h-screen w-screen items-center justify-center">
				<Loader2 className="h-8 w-8 animate-spin" />
			</div>
		);
	}

	return (
		<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
			<div className="mx-auto flex w-full flex-col justify-center space-y-6 sm:w-[350px]">
				<div className="flex flex-col space-y-2 text-center">
					<h1 className="text-2xl font-semibold tracking-tight">
						Enter Invite Code
					</h1>
					<p className="text-sm text-muted-foreground">
						You need an invite code to complete your account setup
					</p>
				</div>
				<Form {...form}>
					<form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
						<FormField
							control={form.control}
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
									Verifying...
								</>
							) : (
								"Continue"
							)}
						</Button>
					</form>
				</Form>
				<div className="text-center">
					<button
						type="button"
						onClick={handleLogout}
						className="text-xs text-muted-foreground hover:text-foreground transition-colors"
					>
						Sign out
					</button>
				</div>
			</div>
		</div>
	);
}
