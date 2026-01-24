"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";

import type { SignUpFormProps } from "./types.js";
import type { FormEvent } from "react";

export function SignUpForm({
	onSuccess,
	onError,
	redirectTo,
	className,
	fields = [],
}: SignUpFormProps) {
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
				const result = await signUp(
					email,
					password,
					fields.length > 0 ? metadata : undefined,
				);
				onSuccess?.(result.user);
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
		<form onSubmit={handleSubmit} className={className}>
			<div style={{ marginBottom: "1rem" }}>
				<label
					htmlFor="ploy-signup-email"
					style={{ display: "block", marginBottom: "0.5rem" }}
				>
					Email
				</label>
				<input
					id="ploy-signup-email"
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
					htmlFor="ploy-signup-password"
					style={{ display: "block", marginBottom: "0.5rem" }}
				>
					Password
				</label>
				<input
					id="ploy-signup-password"
					type="password"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					required
					autoComplete="new-password"
					disabled={isSubmitting}
					minLength={8}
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
					htmlFor="ploy-signup-confirm-password"
					style={{ display: "block", marginBottom: "0.5rem" }}
				>
					Confirm Password
				</label>
				<input
					id="ploy-signup-confirm-password"
					type="password"
					value={confirmPassword}
					onChange={(e) => setConfirmPassword(e.target.value)}
					required
					autoComplete="new-password"
					disabled={isSubmitting}
					style={{
						width: "100%",
						padding: "0.5rem",
						border: "1px solid #ccc",
						borderRadius: "4px",
					}}
				/>
			</div>

			{fields.map((field) => (
				<div key={field} style={{ marginBottom: "1rem" }}>
					<label
						htmlFor={`ploy-signup-${field}`}
						style={{
							display: "block",
							marginBottom: "0.5rem",
							textTransform: "capitalize",
						}}
					>
						{field}
					</label>
					<input
						id={`ploy-signup-${field}`}
						type="text"
						value={metadata[field] || ""}
						onChange={(e) => handleMetadataChange(field, e.target.value)}
						disabled={isSubmitting}
						style={{
							width: "100%",
							padding: "0.5rem",
							border: "1px solid #ccc",
							borderRadius: "4px",
						}}
					/>
				</div>
			))}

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
				{isSubmitting ? "Creating account..." : "Create account"}
			</button>
		</form>
	);
}
