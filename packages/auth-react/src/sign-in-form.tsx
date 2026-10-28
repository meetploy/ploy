"use client";

import { useCallback, useState } from "react";

import {
	AlternativeMethods,
	describeRedirectError,
} from "./alternative-methods.js";
import { mergeAppearance, useAuth } from "./auth-provider.js";
import { ChevronRightIcon, ShieldCheckIcon } from "./icons.js";
import { rootProps, styles, useStyles } from "./styles.js";
import { PloyAuthError } from "./types.js";

import type { PloyUser, SignInFormProps } from "./types.js";
import type { FormEvent } from "react";

export function SignInForm({
	onSuccess,
	onError,
	redirectTo,
	className,
	onSignUpClick,
	theme = "auto",
	appearance,
}: SignInFormProps) {
	useStyles();

	const context = useAuth();
	const {
		signIn,
		signInWithPasskey,
		resendVerification,
		config,
		redirectError,
	} = context;
	const resolvedAppearance = mergeAppearance(context.appearance, appearance);
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [needsVerification, setNeedsVerification] = useState(false);
	const passwordEnabled = config?.password ?? true;
	const shownError = error ?? describeRedirectError(redirectError);
	const forgotPasswordUrl =
		config?.passwordResetEnabled && context.apiUrl
			? `${context.apiUrl}/forgot-password${
					typeof window === "undefined"
						? ""
						: `?redirectTo=${encodeURIComponent(window.location.href)}`
				}`
			: null;

	const run = useCallback(
		async (action: () => Promise<PloyUser>) => {
			setError(null);
			setNotice(null);
			setNeedsVerification(false);
			setIsSubmitting(true);

			try {
				const user = await action();
				onSuccess?.(user);
				if (redirectTo && typeof window !== "undefined") {
					window.location.href = redirectTo;
				}
			} catch (err) {
				const error = err instanceof Error ? err : new Error("Sign in failed");
				setError(error.message);
				setNeedsVerification(
					error instanceof PloyAuthError && error.code === "email_not_verified",
				);
				onError?.(error);
			} finally {
				setIsSubmitting(false);
			}
		},
		[onSuccess, onError, redirectTo],
	);

	const handleResend = useCallback(async () => {
		setIsSubmitting(true);
		try {
			await resendVerification(email, { redirectTo });
			setError(null);
			setNeedsVerification(false);
			setNotice("Verification email sent. Check your inbox.");
		} catch (err) {
			setError(
				err instanceof Error
					? err.message
					: "Could not send the verification email",
			);
		} finally {
			setIsSubmitting(false);
		}
	}, [email, redirectTo, resendVerification]);

	const handleSubmit = useCallback(
		async (e: FormEvent) => {
			e.preventDefault();
			await run(() => signIn(email, password));
		},
		[email, password, signIn, run],
	);

	return (
		<div
			{...rootProps(
				theme,
				resolvedAppearance,
				`${styles.container} ${className ?? ""}`,
			)}
		>
			<div className={styles.card}>
				<div className={styles.header}>
					<h1 className={styles.title}>Sign in to your account</h1>
					<p className={styles.subtitle}>
						Welcome back! Please sign in to continue
					</p>
				</div>

				<AlternativeMethods
					redirectTo={redirectTo}
					disabled={isSubmitting}
					passkeyLabel="Sign in with a passkey"
					onPasskey={
						config?.passkey
							? () => {
									void run(signInWithPasskey);
								}
							: undefined
					}
					showDivider={passwordEnabled}
				/>

				{passwordEnabled ? (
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
								autoComplete="username webauthn"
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
							{forgotPasswordUrl && (
								<a href={forgotPasswordUrl} className={styles.inlineLink}>
									Forgot password?
								</a>
							)}
						</div>

						{shownError && (
							<div className={styles.error} role="alert">
								{shownError}
								{needsVerification && (
									<>
										{" "}
										<button
											type="button"
											className={styles.footerLink}
											disabled={isSubmitting}
											onClick={() => {
												void handleResend();
											}}
										>
											Resend verification email
										</button>
									</>
								)}
							</div>
						)}
						{notice && (
							<div className={styles.notice} role="status">
								{notice}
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
				) : (
					shownError && (
						<div className={styles.error} role="alert">
							{shownError}
						</div>
					)
				)}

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

					{!resolvedAppearance?.hideBranding && (
						<div className={styles.branding}>
							<span>Secured by</span>
							<div className={styles.brandingLogo}>
								<ShieldCheckIcon className={styles.brandingIcon} />
								<span>Ploy Auth</span>
							</div>
						</div>
					)}
				</div>
			</div>
		</div>
	);
}
