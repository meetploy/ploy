"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";
import { styles, useStyles } from "./styles.js";

import type { SignUpFormProps } from "./types.js";
import type { FormEvent } from "react";

function ChevronRightIcon({ className }: { className?: string }) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="24"
			height="24"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
		>
			<path d="m9 18 6-6-6-6" />
		</svg>
	);
}

function ShieldCheckIcon({ className }: { className?: string }) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="24"
			height="24"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
		>
			<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
			<path d="m9 12 2 2 4-4" />
		</svg>
	);
}

export function SignUpForm({
	onSuccess,
	onError,
	redirectTo,
	className,
	fields = [],
	onSignInClick,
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
		<div className={`${styles.container} ${className || ""}`.trim()}>
			<div className={styles.card}>
				{/* Header */}
				<div className={styles.header}>
					<h1 className={styles.title}>Create your account</h1>
					<p className={styles.subtitle}>
						Welcome! Please fill in your details to get started
					</p>
				</div>

				{/* Social Buttons - Commented out for now */}
				{/* <div className={styles.socialButtons}>
					<button type="button" className={styles.socialButton}>
						<svg className={styles.socialIcon} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
							<path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" />
							<path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
							<path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05" />
							<path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
						</svg>
						Google
					</button>
					<button type="button" className={styles.socialButton}>
						<svg className={styles.socialIcon} viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
							<path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
						</svg>
						GitHub
					</button>
				</div> */}

				{/* Divider - Hidden when social buttons are commented out */}
				{/* <div className={styles.divider}>
					<div className={styles.dividerLine} />
					<span className={styles.dividerText}>or</span>
				</div> */}

				{/* Form */}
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
						<label
							htmlFor="ploy-signup-confirm-password"
							className={styles.label}
						>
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

					<button
						type="submit"
						disabled={isSubmitting}
						className={styles.button}
					>
						{isSubmitting ? "Creating account..." : "Continue"}
						{!isSubmitting && (
							<ChevronRightIcon className={styles.buttonIcon} />
						)}
					</button>
				</form>

				{/* Footer Links */}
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
