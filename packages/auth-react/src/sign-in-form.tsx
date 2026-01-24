"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";

import type { SignInFormProps } from "./types.js";
import type { FormEvent } from "react";

export function SignInForm({
	onSuccess,
	onError,
	redirectTo,
	className,
}: SignInFormProps) {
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
				const result = await signIn(email, password);
				onSuccess?.(result.user);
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
		<form onSubmit={handleSubmit} className={className}>
			<div style={{ marginBottom: "1rem" }}>
				<label
					htmlFor="ploy-signin-email"
					style={{ display: "block", marginBottom: "0.5rem" }}
				>
					Email
				</label>
				<input
					id="ploy-signin-email"
					type="email"
					value={email}
					onChange={(e) => setEmail(e.target.value)}
					required
					autoComplete="email"
					disabled={isSubmitting}
					style={{
						width: "100%",
						padding: "0.5rem",
						border: "1px solid #ccc",
						borderRadius: "4px",
					}}
				/>
			</div>

			<div style={{ marginBottom: "1rem" }}>
				<label
					htmlFor="ploy-signin-password"
					style={{ display: "block", marginBottom: "0.5rem" }}
				>
					Password
				</label>
				<input
					id="ploy-signin-password"
					type="password"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					required
					autoComplete="current-password"
					disabled={isSubmitting}
					style={{
						width: "100%",
						padding: "0.5rem",
						border: "1px solid #ccc",
						borderRadius: "4px",
					}}
				/>
			</div>

			{error && (
				<div
					style={{
						marginBottom: "1rem",
						color: "#dc2626",
						fontSize: "0.875rem",
					}}
					role="alert"
				>
					{error}
				</div>
			)}

			<button
				type="submit"
				disabled={isSubmitting}
				style={{
					width: "100%",
					padding: "0.75rem",
					backgroundColor: isSubmitting ? "#9ca3af" : "#3b82f6",
					color: "white",
					border: "none",
					borderRadius: "4px",
					cursor: isSubmitting ? "not-allowed" : "pointer",
				}}
			>
				{isSubmitting ? "Signing in..." : "Sign in"}
			</button>
		</form>
	);
}
