"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";
import { ChevronRightIcon, ShieldCheckIcon } from "./icons.js";
import { styles, useStyles } from "./styles.js";

import type { SignInFormProps } from "./types.js";
import type { FormEvent } from "react";

export function SignInForm({
	onSuccess,
	onError,
	redirectTo,
	className,
	onSignUpClick,
	theme = "auto",
}: SignInFormProps) {
	useStyles();

	const { signIn } = useAuth();
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const handleSubmit = useCallback(
		async (e: FormEvent) => {
			e.preventDefault();
			setError(null);
			setIsSubmitting(true);

			try {
				const user = await signIn(email, password);
				onSuccess?.(user);
				if (redirectTo && typeof window !== "undefined") {
					window.location.href = redirectTo;
				}
			} catch (err) {
				const error = err instanceof Error ? err : new Error("Sign in failed");
				setError(error.message);
				onError?.(error);
			} finally {
				setIsSubmitting(false);
			}
		},
		[email, password, signIn, onSuccess, onError, redirectTo],
	);

	return (
		<div
			className={`${styles.container} ${className ?? ""}`.trim()}
			{...(theme !== "auto" ? { "data-ploy-theme": theme } : {})}
		>
			<div className={styles.card}>
				<div className={styles.header}>
					<h1 className={styles.title}>Sign in to your account</h1>
					<p className={styles.subtitle}>
						Welcome back! Please sign in to continue
					</p>
				</div>

				<form
					className={styles.form}
					onSubmit={(e) => {
						void handleSubmit(e);
					}}
				>
					<div className={styles.field}>
						<label htmlFor="ploy-signin-email" className={styles.label}>
							Email address
						</label>
						<input
							type="email"
							id="ploy-signin-email"
							value={email}
							onChange={(e) => {
								setEmail(e.target.value);
							}}
							required
							autoComplete="email"
							disabled={isSubmitting}
							className={styles.input}
						/>
					</div>

					<div className={styles.field}>
						<label htmlFor="ploy-signin-password" className={styles.label}>
							Password
						</label>
						<input
							type="password"
							id="ploy-signin-password"
							value={password}
							onChange={(e) => {
								setPassword(e.target.value);
							}}
							required
							autoComplete="current-password"
							disabled={isSubmitting}
							className={styles.input}
						/>
					</div>

					{error && (
						<div className={styles.error} role="alert">
							{error}
						</div>
					)}

					<button
						type="submit"
						disabled={isSubmitting}
						className={styles.button}
					>
						{isSubmitting ? "Signing in..." : "Continue"}
						<ChevronRightIcon className={styles.buttonIcon} />
					</button>
				</form>

				<div className={styles.footer}>
					{onSignUpClick && (
						<p className={styles.footerText}>
							Don&apos;t have an account?{" "}
							<button
								type="button"
								onClick={onSignUpClick}
								className={styles.footerLink}
							>
								Sign up
							</button>
						</p>
					)}

					<div className={styles.branding}>
						<span>Secured by</span>
						<div className={styles.brandingLogo}>
							<ShieldCheckIcon className={styles.brandingIcon} />
							<span>Ploy Auth</span>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
