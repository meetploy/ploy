"use client";

import { useCallback, useState } from "react";

import {
	AlternativeMethods,
	describeRedirectError,
} from "./alternative-methods.js";
import { mergeAppearance, useAuth } from "./auth-provider.js";
import { EmailSentStep, emailSignInOptions } from "./email-sent-step.js";
import { ChevronRightIcon, MailIcon, ShieldCheckIcon } from "./icons.js";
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
		sendMagicLink,
		sendEmailCode,
		config,
		redirectError,
	} = context;
	const resolvedAppearance = mergeAppearance(context.appearance, appearance);
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [name, setName] = useState("");
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [needsVerification, setNeedsVerification] = useState(false);
	const [needsName, setNeedsName] = useState(false);
	const [preferMagicLink, setPreferMagicLink] = useState(false);
	const [magicLinkSentTo, setMagicLinkSentTo] = useState<string | null>(null);
	const passwordEnabled = config?.password ?? true;
	const emailOptions = emailSignInOptions(config);
	const magicLinkAvailable = emailOptions.available;
	// Without passwords the sign-in email is the email form's only mode.
	const magicLinkMode =
		magicLinkAvailable && (preferMagicLink || !passwordEnabled);
	const showForm = passwordEnabled || magicLinkAvailable;
	const shownError = error ?? describeRedirectError(redirectError);
	const forgotPasswordUrl =
		config?.passwordResetEnabled && context.apiUrl
			? `${context.apiUrl}/forgot-password${
					typeof window === "undefined"
						? ""
						: `?redirectTo=${encodeURIComponent(window.location.href)}`
				}`
			: null;

	const reset = useCallback(() => {
		setError(null);
		setNotice(null);
		setNeedsVerification(false);
	}, []);

	const run = useCallback(
		async (action: () => Promise<PloyUser>) => {
			reset();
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
		[onSuccess, onError, redirectTo, reset],
	);

	const handleMagicLink = useCallback(async () => {
		reset();
		setIsSubmitting(true);
		try {
			// A code request also carries the link when links are enabled too.
			const send = emailOptions.code ? sendEmailCode : sendMagicLink;
			await send(email, {
				redirectTo,
				metadata: needsName ? { name: name.trim() } : undefined,
			});
			setMagicLinkSentTo(email);
		} catch (err) {
			const error =
				err instanceof Error
					? err
					: new Error("Could not send the sign-in link");
			if (error instanceof PloyAuthError && error.code === "name_required") {
				setNeedsName(true);
				setError("Enter your name to create your account.");
			} else {
				setError(error.message);
			}
			onError?.(error);
		} finally {
			setIsSubmitting(false);
		}
	}, [
		email,
		name,
		needsName,
		redirectTo,
		emailOptions.code,
		sendEmailCode,
		sendMagicLink,
		onError,
		reset,
	]);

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
			if (magicLinkMode) {
				await handleMagicLink();
				return;
			}
			await run(() => signIn(email, password));
		},
		[email, password, signIn, run, magicLinkMode, handleMagicLink],
	);

	const branding = !resolvedAppearance?.hideBranding && (
		<div className={styles.branding}>
			<span>Secured by</span>
			<div className={styles.brandingLogo}>
				<ShieldCheckIcon className={styles.brandingIcon} />
				<span>Ploy Auth</span>
			</div>
		</div>
	);

	if (magicLinkSentTo) {
		return (
			<div
				{...rootProps(
					theme,
					resolvedAppearance,
					`${styles.container} ${className ?? ""}`,
				)}
			>
				<EmailSentStep
					email={magicLinkSentTo}
					withCode={emailOptions.code}
					withLink={emailOptions.link}
					onBack={() => {
						setMagicLinkSentTo(null);
					}}
					onSuccess={onSuccess}
					onError={onError}
					redirectTo={redirectTo}
					branding={branding}
				/>
			</div>
		);
	}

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
					showDivider={showForm}
				/>

				{showForm ? (
					<form
						className={styles.form}
						onSubmit={(e) => {
							void handleSubmit(e);
						}}
					>
						{magicLinkMode && needsName && (
							<div className={styles.field}>
								<label htmlFor="ploy-signin-name" className={styles.label}>
									Name
								</label>
								<input
									type="text"
									id="ploy-signin-name"
									value={name}
									onChange={(e) => {
										setName(e.target.value);
									}}
									required
									autoComplete="name"
									disabled={isSubmitting}
									className={styles.input}
								/>
							</div>
						)}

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

						{!magicLinkMode && (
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
						)}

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
							{magicLinkMode
								? isSubmitting
									? "Sending..."
									: emailOptions.label
								: isSubmitting
									? "Signing in..."
									: "Continue"}
							<ChevronRightIcon className={styles.buttonIcon} />
						</button>

						{magicLinkAvailable && passwordEnabled && (
							<button
								type="button"
								className={styles.socialButton}
								disabled={isSubmitting}
								onClick={() => {
									reset();
									setPreferMagicLink(!preferMagicLink);
								}}
							>
								<MailIcon className={styles.socialIcon} />
								<span>
									{magicLinkMode
										? "Sign in with a password instead"
										: emailOptions.label}
								</span>
							</button>
						)}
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

					{branding}
				</div>
			</div>
		</div>
	);
}
