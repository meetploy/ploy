"use client";

import { useCallback, useState } from "react";

import { useAuth } from "./auth-provider.js";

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
		<div className={`w-full max-w-[400px] mx-auto ${className || ""}`}>
			<div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-8 sm:p-10">
				{/* Header */}
				<div className="text-center mb-8">
					<h1 className="text-xl font-bold text-gray-900 mb-2">
						Create your account
					</h1>
					<p className="text-gray-500 text-sm">
						Welcome! Please fill in your details to get started
					</p>
				</div>

				{/* Social Buttons - Commented out for now */}
				{/* <div className="flex gap-3 mb-6">
					<button className="flex-1 flex items-center justify-center gap-2 bg-white border border-gray-200 rounded-lg py-2.5 px-4 hover:bg-gray-50 transition-colors text-sm font-medium text-gray-700">
						<svg className="w-4 h-4" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
							<path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4" />
							<path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
							<path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05" />
							<path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
						</svg>
						Google
					</button>
					<button className="flex-1 flex items-center justify-center gap-2 bg-white border border-gray-200 rounded-lg py-2.5 px-4 hover:bg-gray-50 transition-colors text-sm font-medium text-gray-700">
						<GithubIcon className="w-4 h-4 text-gray-900" />
						GitHub
					</button>
				</div> */}

				{/* Divider - Hidden when social buttons are commented out */}
				{/* <div className="relative flex items-center justify-center mb-6">
					<div className="absolute inset-0 flex items-center">
						<div className="w-full border-t border-gray-200"></div>
					</div>
					<span className="relative bg-white px-3 text-gray-500 text-sm">or</span>
				</div> */}

				{/* Form */}
				<form className="space-y-4" onSubmit={handleSubmit}>
					<div>
						<label
							htmlFor="ploy-signup-email"
							className="block text-sm font-medium text-gray-700 mb-1.5"
						>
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
							className="w-full px-3 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900/10 focus:border-gray-900 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
						/>
					</div>

					<div>
						<label
							htmlFor="ploy-signup-password"
							className="block text-sm font-medium text-gray-700 mb-1.5"
						>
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
							className="w-full px-3 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900/10 focus:border-gray-900 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
						/>
					</div>

					<div>
						<label
							htmlFor="ploy-signup-confirm-password"
							className="block text-sm font-medium text-gray-700 mb-1.5"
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
							className="w-full px-3 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900/10 focus:border-gray-900 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
						/>
					</div>

					{fields.map((field) => (
						<div key={field}>
							<label
								htmlFor={`ploy-signup-${field}`}
								className="block text-sm font-medium text-gray-700 mb-1.5 capitalize"
							>
								{field}
							</label>
							<input
								id={`ploy-signup-${field}`}
								type="text"
								value={metadata[field] || ""}
								onChange={(e) => handleMetadataChange(field, e.target.value)}
								disabled={isSubmitting}
								className="w-full px-3 py-2.5 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-gray-900/10 focus:border-gray-900 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
							/>
						</div>
					))}

					{error && (
						<div
							className="text-red-600 text-sm bg-red-50 border border-red-200 rounded-lg px-3 py-2"
							role="alert"
						>
							{error}
						</div>
					)}

					<button
						type="submit"
						disabled={isSubmitting}
						className="w-full bg-[#2e2e2e] hover:bg-[#1a1a1a] text-white font-medium py-2.5 px-4 rounded-lg flex items-center justify-center gap-2 transition-colors mt-6 group disabled:opacity-50 disabled:cursor-not-allowed"
					>
						{isSubmitting ? "Creating account..." : "Continue"}
						{!isSubmitting && (
							<ChevronRightIcon className="w-4 h-4 text-gray-400 group-hover:text-white transition-colors" />
						)}
					</button>
				</form>

				{/* Footer Links */}
				<div className="mt-8 text-center space-y-6">
					{onSignInClick && (
						<p className="text-sm text-gray-500">
							Already have an account?{" "}
							<button
								type="button"
								onClick={onSignInClick}
								className="text-gray-900 font-medium hover:underline"
							>
								Sign in
							</button>
						</p>
					)}

					<div className="flex items-center justify-center gap-1.5 text-gray-400 text-sm pt-6 border-t border-gray-100">
						<span>Secured by</span>
						<div className="flex items-center gap-1 text-gray-500 font-semibold">
							<ShieldCheckIcon className="w-4 h-4" />
							<span>Ploy Auth</span>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
