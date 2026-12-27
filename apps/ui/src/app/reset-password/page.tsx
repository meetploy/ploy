"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, ArrowLeft, CheckCircle } from "lucide-react";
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
import { useAuth } from "@/lib/auth-client";

import { Button, Input } from "@meetploy/storybook";

const resetPasswordSchema = z
	.object({
		password: z
			.string()
			.min(8, { message: "Password must be at least 8 characters" }),
		confirmPassword: z.string(),
	})
	.refine((data) => data.password === data.confirmPassword, {
		message: "Passwords do not match",
		path: ["confirmPassword"],
	});

export default function ResetPassword() {
	const searchParams = useSearchParams();
	const router = useRouter();
	const [isLoading, setIsLoading] = useState(false);
	const [isSuccess, setIsSuccess] = useState(false);
	const [token, setToken] = useState<string | null>(null);
	const { resetPassword } = useAuth();

	useEffect(() => {
		const tokenParam = searchParams.get("token");
		setToken(tokenParam);
	}, [searchParams]);

	const form = useForm<z.infer<typeof resetPasswordSchema>>({
		resolver: zodResolver(resetPasswordSchema),
		defaultValues: {
			password: "",
			confirmPassword: "",
		},
	});

	async function handleSubmit(values: z.infer<typeof resetPasswordSchema>) {
		if (!token) {
			toast({
				title: "Invalid reset link",
				description: "Please request a new password reset link.",
				variant: "destructive",
			});
			return;
		}

		setIsLoading(true);
		try {
			const result = await resetPassword({
				token,
				newPassword: values.password,
			});

			if (result.error) {
				toast({
					title: result.error.message || "Failed to reset password",
					variant: "destructive",
				});
			} else {
				setIsSuccess(true);
				toast({
					title: "Password reset successful",
					description: "You can now sign in with your new password.",
				});
				setTimeout(() => {
					router.push("/login");
				}, 2000);
			}
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to reset password",
				variant: "destructive",
			});
		} finally {
			setIsLoading(false);
		}
	}

	if (!token) {
		return (
			<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
				<div className="mx-auto flex w-full flex-col justify-center space-y-6 sm:w-[350px]">
					<div className="flex flex-col space-y-2 text-center">
						<h1 className="text-2xl font-semibold tracking-tight">
							Invalid reset link
						</h1>
						<p className="text-sm text-muted-foreground">
							This password reset link is invalid or has expired.
						</p>
					</div>
					<Button
						className="w-full"
						render={<Link prefetch={true} href="/forgot-password" />}
					>
						Request new reset link
					</Button>
					<Link
						prefetch={true}
						href="/login"
						className="flex items-center justify-center text-sm text-muted-foreground hover:text-primary"
					>
						<ArrowLeft className="mr-2 h-4 w-4" />
						Back to login
					</Link>
				</div>
			</div>
		);
	}

	if (isSuccess) {
		return (
			<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
				<div className="mx-auto flex w-full flex-col justify-center space-y-6 sm:w-[350px]">
					<div className="flex flex-col items-center space-y-4 text-center">
						<CheckCircle className="h-12 w-12 text-green-500" />
						<h1 className="text-2xl font-semibold tracking-tight">
							Password reset successful
						</h1>
						<p className="text-sm text-muted-foreground">
							Redirecting you to login...
						</p>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="px-4 sm:px-0 max-w-[64rem] mx-auto flex h-screen w-screen flex-col items-center justify-center">
			<div className="mx-auto flex w-full flex-col justify-center space-y-6 sm:w-[350px]">
				<div className="flex flex-col space-y-2 text-center">
					<h1 className="text-2xl font-semibold tracking-tight">
						Set new password
					</h1>
					<p className="text-sm text-muted-foreground">
						Enter your new password below
					</p>
				</div>

				<Form {...form}>
					<form
						method="post"
						onSubmit={form.handleSubmit(handleSubmit)}
						className="space-y-4"
					>
						<FormField
							control={form.control}
							name="password"
							render={({ field }) => (
								<FormItem>
									<FormLabel>New Password</FormLabel>
									<FormControl>
										<Input
											type="password"
											placeholder="At least 8 characters"
											autoComplete="new-password"
											autoFocus
											{...field}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
						<FormField
							control={form.control}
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
						<Button type="submit" className="w-full" disabled={isLoading}>
							{isLoading ? (
								<>
									<Loader2 className="mr-2 h-4 w-4 animate-spin" />
									Resetting...
								</>
							) : (
								"Reset password"
							)}
						</Button>
					</form>
				</Form>

				<Link
					prefetch={true}
					href="/login"
					className="flex items-center justify-center text-sm text-muted-foreground hover:text-primary"
				>
					<ArrowLeft className="mr-2 h-4 w-4" />
					Back to login
				</Link>
			</div>
		</div>
	);
}
