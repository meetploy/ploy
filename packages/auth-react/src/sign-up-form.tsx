"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";
import { styles, useStyles } from "./styles.js";

import type { SignUpFormProps } from "./types.js";
import type { FormEvent } from "react";

export function SignUpForm({
	onSuccess,
	onError,
	redirectTo,
	className,
	fields = [],
	onSignInClick,
	theme = "auto",
}: SignUpFormProps) {
	useStyles();

	const { signUp } = useAuth();
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [metadata, setMetadata] = useState<Record<string, string>>({});
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const handleSubmit = useCallback(
		async (e: FormEvent) => {
			e.preventDefault();
			setError(null);

			if (password !== confirmPassword) {
				setError("Passwords do not match");
				return;
			}

			if (password.length < 8) {
				setError("Password must be at least 8 characters");
				return;
			}

			setIsSubmitting(true);

			try {
				const user = await signUp(
					email,
					password,
					fields.length > 0 ? metadata : undefined,
				);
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
		[
			email,
			password,
			confirmPassword,
			metadata,
			fields,
			signUp,
			onSuccess,
			onError,
			redirectTo,
		],
	);

	const handleMetadataChange = useCallback((key: string, value: string) => {
		setMetadata((prev) => ({ ...prev, [key]: value }));
	}, []);

	return (
		<div
			className={`${styles.container} ${className || ""}`.trim()}
			{...(theme !== "auto" ? { "data-ploy-theme": theme } : {})}
		>
			<h1 className={styles.title}>Sign up</h1>

			<form className={styles.form} onSubmit={handleSubmit}>
				<div className={styles.field}>
					<label htmlFor="ploy-signup-email" className={styles.label}>
						Email address
					</label>
					<input
						type="email"
						id="ploy-signup-email"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
						required
						autoComplete="email"
						disabled={isSubmitting}
						className={styles.input}
					/>
				</div>

				<div className={styles.field}>
					<label htmlFor="ploy-signup-password" className={styles.label}>
						Password
					</label>
					<input
						type="password"
						id="ploy-signup-password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						required
						autoComplete="new-password"
						disabled={isSubmitting}
						minLength={8}
						className={styles.input}
					/>
				</div>

				<div className={styles.field}>
					<label htmlFor="ploy-signup-confirm-password" className={styles.label}>
						Confirm password
					</label>
					<input
						type="password"
						id="ploy-signup-confirm-password"
						value={confirmPassword}
						onChange={(e) => setConfirmPassword(e.target.value)}
						required
						autoComplete="new-password"
						disabled={isSubmitting}
						className={styles.input}
					/>
				</div>

				{fields.map((field) => (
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
							onChange={(e) => handleMetadataChange(field, e.target.value)}
							disabled={isSubmitting}
							className={styles.input}
						/>
					</div>
				))}

				{error && (
					<div className={styles.error} role="alert">
						{error}
					</div>
				)}

				<button type="submit" disabled={isSubmitting} className={styles.button}>
					{isSubmitting ? "Creating account..." : "Sign up"}
				</button>
			</form>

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
		</div>
	);
}
