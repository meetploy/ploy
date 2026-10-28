"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";
import { ChevronRightIcon } from "./icons.js";
import { styles } from "./styles.js";

import type { PloyUser } from "./types.js";
import type { FormEvent, ReactNode } from "react";

const CODE_LENGTH = 6;

/** Which sign-in email a form can send, from the project config. */
export function emailSignInOptions(
	config: {
		magicLink?: boolean;
		emailCode?: boolean;
	} | null,
): { available: boolean; code: boolean; link: boolean; label: string } {
	const code = config?.emailCode ?? false;
	const link = config?.magicLink ?? false;
	return {
		available: code || link,
		code,
		link,
		label:
			code && !link ? "Email me a sign-in code" : "Email me a sign-in link",
	};
}

/**
 * The "check your inbox" step after a sign-in email was sent. With codes
 * enabled it asks for the 6-digit code (typed or pasted) and signs in.
 */
export function EmailSentStep({
	email,
	withCode,
	withLink,
	onBack,
	onSuccess,
	onError,
	redirectTo,
	branding,
}: {
	email: string;
	withCode: boolean;
	withLink: boolean;
	onBack: () => void;
	onSuccess?: (user: PloyUser) => void;
	onError?: (error: Error) => void;
	redirectTo?: string;
	branding: ReactNode;
}) {
	const { verifyEmailCode } = useAuth();
	const [code, setCode] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);

	const verify = useCallback(
		async (value: string) => {
			setError(null);
			setIsSubmitting(true);
			try {
				const user = await verifyEmailCode(email, value);
				onSuccess?.(user);
				if (redirectTo && typeof window !== "undefined") {
					window.location.href = redirectTo;
				}
			} catch (err) {
				const error =
					err instanceof Error ? err : new Error("Could not verify the code");
				setError(error.message);
				onError?.(error);
			} finally {
				setIsSubmitting(false);
			}
		},
		[email, onError, onSuccess, redirectTo, verifyEmailCode],
	);

	const update = (raw: string) => {
		const digits = raw.replace(/\D/g, "").slice(0, CODE_LENGTH);
		setCode(digits);
		// A pasted or fully typed code signs in right away.
		if (digits.length === CODE_LENGTH && !isSubmitting) {
			void verify(digits);
		}
	};

	const subtitle = withCode
		? `We emailed ${withLink ? "a sign-in link and a code" : "a code"} to ${email}. Enter the code to continue. It expires in 10 minutes.`
		: `We sent a sign-in link to ${email}. It expires in 15 minutes.`;

	return (
		<div className={styles.card}>
			<div className={styles.header}>
				<h1 className={styles.title}>
					{withCode ? "We emailed you a code" : "Check your inbox"}
				</h1>
				<p className={styles.subtitle}>{subtitle}</p>
			</div>
			{withCode && (
				<form
					className={styles.form}
					onSubmit={(e: FormEvent) => {
						e.preventDefault();
						void verify(code);
					}}
				>
					<div className={styles.field}>
						<label htmlFor="ploy-email-code" className={styles.label}>
							Sign-in code
						</label>
						<input
							id="ploy-email-code"
							type="text"
							inputMode="numeric"
							autoComplete="one-time-code"
							pattern="[0-9]{6}"
							maxLength={CODE_LENGTH}
							value={code}
							onChange={(e) => {
								update(e.target.value);
							}}
							onPaste={(e) => {
								e.preventDefault();
								update(e.clipboardData.getData("text"));
							}}
							required
							autoFocus
							disabled={isSubmitting}
							className={styles.codeInput}
						/>
					</div>
					{error && (
						<div className={styles.error} role="alert">
							{error}
						</div>
					)}
					<button
						type="submit"
						disabled={isSubmitting || code.length !== CODE_LENGTH}
						className={styles.button}
					>
						{isSubmitting ? "Signing in..." : "Continue"}
						<ChevronRightIcon className={styles.buttonIcon} />
					</button>
				</form>
			)}
			<button
				type="button"
				className={styles.socialButton}
				disabled={isSubmitting}
				onClick={onBack}
			>
				Use a different email
			</button>
			<div className={styles.footer}>{branding}</div>
		</div>
	);
}
