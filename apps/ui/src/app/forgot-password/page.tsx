"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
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

const forgotPasswordSchema = z.object({
	email: z.string().email({ message: "Please enter a valid email address" }),
});

export default function ForgotPassword() {
	const [isLoading, setIsLoading] = useState(false);
	const [isSubmitted, setIsSubmitted] = useState(false);
	const { requestPasswordReset } = useAuth();

	const form = useForm<z.infer<typeof forgotPasswordSchema>>({
		resolver: zodResolver(forgotPasswordSchema),
		defaultValues: {
			email: "",
		},
	});

	async function handleSubmit(values: z.infer<typeof forgotPasswordSchema>) {
		setIsLoading(true);
		try {
			await requestPasswordReset({
				email: values.email,
				redirectTo: "/reset-password",
			});
			setIsSubmitted(true);
		} catch (error: unknown) {
			toast({
				title: (error as Error)?.message || "Failed to send reset email",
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
						Reset your password
					</h1>
					<p className="text-sm text-muted-foreground">
						{isSubmitted
							? "Check your email for a reset link"
							: "Enter your email and we'll send you a reset link"}
					</p>
				</div>

				{isSubmitted ? (
					<div className="space-y-4">
						<div className="rounded-lg border bg-muted/50 p-4 text-center">
							<p className="text-sm text-muted-foreground">
								If an account exists with that email, you will receive a
								password reset link shortly.
							</p>
						</div>
						<Button
							variant="outline"
							className="w-full"
							onClick={() => {
								setIsSubmitted(false);
							}}
						>
							Try another email
						</Button>
					</div>
				) : (
					<Form {...form}>
						<form
							method="post"
							onSubmit={form.handleSubmit(handleSubmit)}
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
												autoFocus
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
										Sending...
									</>
								) : (
									"Send reset link"
								)}
							</Button>
						</form>
					</Form>
				)}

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
