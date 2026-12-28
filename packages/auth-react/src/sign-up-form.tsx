"use client";

import { useCallback, useState } from "react";

import {
	AlternativeMethods,
	describeRedirectError,
} from "./alternative-methods.js";
import { mergeAppearance, useAuth } from "./auth-provider.js";
import { EmailSentStep, emailSignInOptions } from "./email-sent-step.js";
import {
	ChevronRightIcon,
	MailIcon,
	PasskeyIcon,
	ShieldCheckIcon,
} from "./icons.js";
import {
	signUpFields,
	signUpFieldsError,
	signUpMetadata,
} from "./sign-up-fields.js";
import { rootProps, styles, useStyles } from "./styles.js";

import type { PloyUser, SignUpFormProps } from "./types.js";
import type { FormEvent } from "react";

export function SignUpForm({
	onSuccess,
	onError,
	redirectTo,
	className,
	fields = [],
	onSignInClick,
	theme = "auto",
	appearance,
}: SignUpFormProps) {
	useStyles();

	const context = useAuth();
	const {
		signUp,
		signUpWithPasskey,
		sendMagicLink,
		sendEmailCode,
		config,
		redirectError,
	} = context;
	const resolvedAppearance = mergeAppearance(context.appearance, appearance);
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [metadata, setMetadata] = useState<Record<string, string>>({});
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const passwordEnabled = config?.password ?? true;
	const passkeyEnabled = config?.passkey ?? false;
	const emailOptions = emailSignInOptions(config);
	const [emailSentTo, setEmailSentTo] = useState<string | null>(null);
	const shownError = error ?? describeRedirectError(redirectError);
	const requireName = config?.requireName ?? false;
	const shownFields = signUpFields(fields, requireName);
	const fieldMetadata = signUpMetadata(shownFields, metadata);
	const fieldsError = signUpFieldsError(metadata, requireName);

	const run = useCallback(
		async (action: () => Promise<PloyUser>, withPassword = false) => {
			setError(null);
			setNotice(null);
			setIsSubmitting(true);

			try {
				const user = await action();
				// Password accounts sign in only after verifying their email.
				if (
					withPassword &&
					config?.emailVerificationRequired &&
					!user.emailVerified
				) {
					setNotice(
						`Check your inbox: we sent a link to ${user.email} to verify your email address.`,
					);
					return;
				}
				onSuccess?.(user);
				if (redirectTo && typeof window !== "undefined") {
					window.location.href = redirectTo;
				}
			} catch (err) {
				const error = err instanceof Error ? err : new Error("Sign up failed");
				setError(error.message);
				onError?.(error);
			} finally {
				setIsSubmitting(false);
			}
		},
		[onSuccess, onError, redirectTo, config?.emailVerificationRequired],
	);

	const signUpWithKey = useCallback(async () => {
		if (!email) {
			setError("Enter your email address first");
			return;
		}
		if (fieldsError) {
			setError(fieldsError);
			return;
		}
		await run(() => signUpWithPasskey(email, fieldMetadata));
	}, [email, fieldsError, fieldMetadata, run, signUpWithPasskey]);

	/** Sign up with a link or code by email: the account is created on use. */
	const signUpWithEmail = useCallback(async () => {
		if (!email) {
			setError("Enter your email address first");
			return;
		}
		if (fieldsError) {
			setError(fieldsError);
			return;
		}
		setError(null);
		setNotice(null);
		setIsSubmitting(true);
		try {
			const send = emailOptions.code ? sendEmailCode : sendMagicLink;
			await send(email, {
				redirectTo,
				metadata: fieldMetadata,
			});
			setEmailSentTo(email);
		} catch (err) {
			const error =
				err instanceof Error ? err : new Error("Could not send the email");
			setError(error.message);
			onError?.(error);
		} finally {
			setIsSubmitting(false);
		}
	}, [
		email,
		emailOptions.code,
		fieldsError,
		fieldMetadata,
		onError,
		redirectTo,
		sendEmailCode,
		sendMagicLink,
	]);

	const handleSubmit = useCallback(
		async (e: FormEvent) => {
			e.preventDefault();
			if (!passwordEnabled) {
				await (passkeyEnabled || !emailOptions.available
					? signUpWithKey()
					: signUpWithEmail());
				return;
			}
			if (password.length < 8) {
				setError("Password must be at least 8 characters");
				return;
			}
			if (fieldsError) {
				setError(fieldsError);
				return;
			}
			await run(
				() => signUp(email, password, fieldMetadata, { redirectTo }),
				true,
			);
		},
		[
			email,
			password,
			fieldsError,
			fieldMetadata,
			redirectTo,
			signUp,
			run,
			passwordEnabled,
			passkeyEnabled,
			emailOptions.available,
			signUpWithKey,
			signUpWithEmail,
		],
	);

	const handleMetadataChange = useCallback((key: string, value: string) => {
		setMetadata((prev) => ({ ...prev, [key]: value }));
	}, []);

	const emailPrimary =
		!passwordEnabled && !passkeyEnabled && emailOptions.available;

	const branding = !resolvedAppearance?.hideBranding && (
		<div className={styles.branding}>
			<span>Secured by</span>
			<div className={styles.brandingLogo}>
				<ShieldCheckIcon className={styles.brandingIcon} />
				<span>Ploy Auth</span>
			</div>
		</div>
	);

	if (emailSentTo) {
		return (
			<div
				{...rootProps(
					theme,
					resolvedAppearance,
					`${styles.container} ${className ?? ""}`,
				)}
			>
				<EmailSentStep
					email={emailSentTo}
					withCode={emailOptions.code}
					withLink={emailOptions.link}
					onBack={() => {
						setEmailSentTo(null);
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
					<h1 className={styles.title}>Create your account</h1>
					<p className={styles.subtitle}>
						Welcome! Please fill in your details to get started
					</p>
				</div>

				{config?.allowSignups === false ? (
					<div className={styles.error} role="alert">
						Sign-ups are disabled for this app.
					</div>
				) : (
					<>
						<AlternativeMethods
							redirectTo={redirectTo}
							disabled={isSubmitting}
							showDivider
						/>

						<form
							className={styles.form}
							onSubmit={(e) => {
								void handleSubmit(e);
							}}
						>
							<div className={styles.field}>
								<label htmlFor="ploy-signup-email" className={styles.label}>
									Email address
								</label>
								<input
									type="email"
									id="ploy-signup-email"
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

							{passwordEnabled && (
								<div className={styles.field}>
									<label
										htmlFor="ploy-signup-password"
										className={styles.label}
									>
										Password
									</label>
									<input
										type="password"
										id="ploy-signup-password"
										value={password}
										onChange={(e) => {
											setPassword(e.target.value);
										}}
										required
										autoComplete="new-password"
										disabled={isSubmitting}
										minLength={8}
										className={styles.input}
									/>
								</div>
							)}

							{shownFields.map((field) => (
								<div key={field} className={styles.field}>
									<label
										htmlFor={`ploy-signup-${field}`}
										className={styles.label}
										style={{ textTransform: "capitalize" }}
									>
										{field}
									</label>
									<input
										id={`ploy-signup-${field}`}
										type="text"
										value={metadata[field] || ""}
										onChange={(e) => {
											handleMetadataChange(field, e.target.value);
										}}
										required={requireName && field === "name"}
										autoComplete={field === "name" ? "name" : undefined}
										disabled={isSubmitting}
										className={styles.input}
									/>
								</div>
							))}

							{shownError && (
								<div className={styles.error} role="alert">
									{shownError}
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
								{emailPrimary
									? isSubmitting
										? "Sending..."
										: emailOptions.label
									: isSubmitting
										? "Creating account..."
										: passwordEnabled
											? "Continue"
											: "Continue with a passkey"}
								<ChevronRightIcon className={styles.buttonIcon} />
							</button>

							{passwordEnabled && passkeyEnabled && (
								<button
									type="button"
									disabled={isSubmitting}
									className={styles.socialButton}
									onClick={() => {
										void signUpWithKey();
									}}
								>
									<PasskeyIcon className={styles.socialIcon} />
									<span>Use a passkey instead of a password</span>
								</button>
							)}

							{emailOptions.available && !emailPrimary && (
								<button
									type="button"
									disabled={isSubmitting}
									className={styles.socialButton}
									onClick={() => {
										void signUpWithEmail();
									}}
								>
									<MailIcon className={styles.socialIcon} />
									<span>{emailOptions.label}</span>
								</button>
							)}
						</form>
					</>
				)}

				<div className={styles.footer}>
					{onSignInClick && (
						<p className={styles.footerText}>
							Already have an account?{" "}
							<button
								type="button"
								onClick={onSignInClick}
								className={styles.footerLink}
							>
								Sign in
							</button>
						</p>
					)}

					{branding}
				</div>
			</div>
		</div>
	);
}
