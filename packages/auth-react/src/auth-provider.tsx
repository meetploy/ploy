"use client";

import {
	startAuthentication,
	startRegistration,
	type PublicKeyCredentialCreationOptionsJSON,
	type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useState,
} from "react";

import { PloyAuthError } from "./types.js";

import type {
	AuthAppearance,
	AuthConfig,
	AuthContextValue,
	AuthProviderId,
	PloyIdentity,
	PloyPasskey,
	PloyUser,
} from "./types.js";
import type { ReactNode } from "react";

const AuthContext = createContext<AuthContextValue | null>(null);

const REDIRECT_ERROR_PARAM = "ploy_auth_error";

interface AuthProviderProps {
	children: ReactNode;
	/**
	 * Base URL for auth API.
	 * In development with `initPloyForDev()`, this is automatically set via
	 * NEXT_PUBLIC_PLOY_AUTH_URL environment variable.
	 * In production (deployed to Ploy), defaults to /_ploy/auth.
	 * With a shared session domain this may be another subdomain, e.g.
	 * `https://auth.example.com/_ploy/auth`; requests send credentials, and
	 * redirects back to the app are always absolute.
	 */
	apiUrl?: string;
	/** Default appearance for every Ploy Auth component below the provider. */
	appearance?: AuthAppearance;
}

function getDefaultApiUrl(): string {
	// Check for dev environment variable set by initPloyForDev()
	if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_PLOY_AUTH_URL) {
		return process.env.NEXT_PUBLIC_PLOY_AUTH_URL;
	}
	// Default to the deployed Ploy auth route
	return "/_ploy/auth";
}

async function request<T>(
	url: string,
	init: Omit<RequestInit, "headers"> = {},
	fallbackError = "Request failed",
): Promise<T> {
	const response = await fetch(url, {
		credentials: "include",
		...init,
		headers: init.body ? { "Content-Type": "application/json" } : undefined,
	});
	const data = (await response.json().catch(() => ({}))) as T & {
		error?: unknown;
		message?: unknown;
		code?: unknown;
	};
	if (!response.ok) {
		const message =
			typeof data.error === "string"
				? data.error
				: typeof data.message === "string"
					? data.message
					: fallbackError;
		throw new PloyAuthError(
			message,
			typeof data.code === "string" ? data.code : null,
			response.status,
		);
	}
	return data;
}

function absoluteUrl(path: string | undefined): string | undefined {
	if (typeof window === "undefined") {
		return path;
	}
	return new URL(path ?? window.location.href, window.location.href).href;
}

function takeRedirectError(): string | null {
	if (typeof window === "undefined") {
		return null;
	}
	const url = new URL(window.location.href);
	const error = url.searchParams.get(REDIRECT_ERROR_PARAM);
	if (error) {
		url.searchParams.delete(REDIRECT_ERROR_PARAM);
		window.history.replaceState(window.history.state, "", url.toString());
	}
	return error;
}

export function AuthProvider({
	children,
	apiUrl = getDefaultApiUrl(),
	appearance,
}: AuthProviderProps) {
	const [user, setUser] = useState<PloyUser | null>(null);
	const [config, setConfig] = useState<AuthConfig | null>(null);
	const [isLoading, setIsLoading] = useState(true);
	const [redirectError, setRedirectError] = useState<string | null>(null);

	useEffect(() => {
		setRedirectError(takeRedirectError());
		void Promise.all([
			request<{ user: PloyUser }>(`${apiUrl}/me`)
				.then((data) => {
					setUser(data.user);
				})
				.catch(() => {
					setUser(null);
				}),
			request<AuthConfig>(`${apiUrl}/config`)
				.then(setConfig)
				.catch(() => {
					setConfig(null);
				}),
		]).finally(() => {
			setIsLoading(false);
		});
	}, [apiUrl]);

	const signUp = useCallback(
		async (
			email: string,
			password: string,
			metadata?: Record<string, unknown>,
			options?: { redirectTo?: string },
		): Promise<PloyUser> => {
			const data = await request<{
				user: PloyUser;
				emailVerificationRequired?: boolean;
			}>(
				`${apiUrl}/signup`,
				{
					method: "POST",
					body: JSON.stringify({
						email,
						password,
						metadata,
						redirect: absoluteUrl(options?.redirectTo),
					}),
				},
				"Sign up failed",
			);
			// Without a verified email there is no session yet.
			if (!data.emailVerificationRequired) {
				setUser(data.user);
			}
			return data.user;
		},
		[apiUrl],
	);

	const signIn = useCallback(
		async (email: string, password: string): Promise<PloyUser> => {
			const data = await request<{ user: PloyUser }>(
				`${apiUrl}/signin`,
				{ method: "POST", body: JSON.stringify({ email, password }) },
				"Sign in failed",
			);
			setUser(data.user);
			return data.user;
		},
		[apiUrl],
	);

	const requestPasswordReset = useCallback(
		async (email: string, options?: { redirectTo?: string }) => {
			await request(
				`${apiUrl}/password/forgot`,
				{
					method: "POST",
					body: JSON.stringify({
						email,
						redirect: absoluteUrl(options?.redirectTo),
					}),
				},
				"Could not send the reset email",
			);
		},
		[apiUrl],
	);

	const resetPassword = useCallback(
		async (token: string, password: string) => {
			await request(
				`${apiUrl}/password/reset`,
				{ method: "POST", body: JSON.stringify({ token, password }) },
				"Could not reset the password",
			);
			setUser(null);
		},
		[apiUrl],
	);

	const requestSignInEmail = useCallback(
		async (
			path: "magic-link" | "email-code",
			email: string,
			options?: { redirectTo?: string; metadata?: Record<string, unknown> },
		) => {
			await request(
				`${apiUrl}/${path}`,
				{
					method: "POST",
					body: JSON.stringify({
						email,
						metadata: options?.metadata,
						redirect: absoluteUrl(options?.redirectTo),
					}),
				},
				path === "magic-link"
					? "Could not send the sign-in link"
					: "Could not send the sign-in code",
			);
		},
		[apiUrl],
	);

	const sendMagicLink = useCallback(
		(
			email: string,
			options?: { redirectTo?: string; metadata?: Record<string, unknown> },
		) => requestSignInEmail("magic-link", email, options),
		[requestSignInEmail],
	);

	const sendEmailCode = useCallback(
		(
			email: string,
			options?: { redirectTo?: string; metadata?: Record<string, unknown> },
		) => requestSignInEmail("email-code", email, options),
		[requestSignInEmail],
	);

	const verifyEmailCode = useCallback(
		async (email: string, code: string): Promise<PloyUser> => {
			const data = await request<{ user: PloyUser }>(
				`${apiUrl}/email-code/verify`,
				{ method: "POST", body: JSON.stringify({ email, code }) },
				"Could not verify the code",
			);
			setUser(data.user);
			return data.user;
		},
		[apiUrl],
	);

	const changePassword = useCallback(
		async (input: {
			currentPassword?: string;
			newPassword: string;
		}): Promise<PloyUser> => {
			const data = await request<{ user: PloyUser }>(
				`${apiUrl}/password/change`,
				{ method: "POST", body: JSON.stringify(input) },
				"Could not change the password",
			);
			setUser(data.user);
			return data.user;
		},
		[apiUrl],
	);

	const resendVerification = useCallback(
		async (email: string, options?: { redirectTo?: string }) => {
			await request(
				`${apiUrl}/email/verify/request`,
				{
					method: "POST",
					body: JSON.stringify({
						email,
						redirect: absoluteUrl(options?.redirectTo),
					}),
				},
				"Could not send the verification email",
			);
		},
		[apiUrl],
	);

	const signInWithProvider = useCallback(
		(provider: AuthProviderId, options?: { redirectTo?: string }) => {
			const redirectTo = new URL(
				options?.redirectTo ?? window.location.href,
				window.location.href,
			).href;
			window.location.href = `${apiUrl}/oauth/${provider}?redirectTo=${encodeURIComponent(redirectTo)}`;
		},
		[apiUrl],
	);

	const signInWithPasskey = useCallback(async (): Promise<PloyUser> => {
		const { options } = await request<{
			options: PublicKeyCredentialRequestOptionsJSON;
		}>(`${apiUrl}/passkey/login/options`, {
			method: "POST",
			body: "{}",
		});
		const response = await startAuthentication({ optionsJSON: options });
		const data = await request<{ user: PloyUser }>(
			`${apiUrl}/passkey/login/verify`,
			{ method: "POST", body: JSON.stringify({ response }) },
			"Passkey sign-in failed",
		);
		setUser(data.user);
		return data.user;
	}, [apiUrl]);

	const registerPasskey = useCallback(
		async (body: Record<string, unknown>, name?: string) => {
			const { options } = await request<{
				options: PublicKeyCredentialCreationOptionsJSON;
			}>(`${apiUrl}/passkey/register/options`, {
				method: "POST",
				body: JSON.stringify(body),
			});
			const response = await startRegistration({ optionsJSON: options });
			return await request<{ user: PloyUser }>(
				`${apiUrl}/passkey/register/verify`,
				{ method: "POST", body: JSON.stringify({ response, name }) },
				"Passkey registration failed",
			);
		},
		[apiUrl],
	);

	const signUpWithPasskey = useCallback(
		async (
			email: string,
			metadata?: Record<string, unknown>,
		): Promise<PloyUser> => {
			const data = await registerPasskey({ email, metadata });
			setUser(data.user);
			return data.user;
		},
		[registerPasskey],
	);

	const addPasskey = useCallback(
		async (name?: string): Promise<void> => {
			await registerPasskey({}, name);
		},
		[registerPasskey],
	);

	const listPasskeys = useCallback(async (): Promise<PloyPasskey[]> => {
		const data = await request<{ passkeys: PloyPasskey[] }>(
			`${apiUrl}/passkeys`,
		);
		return data.passkeys;
	}, [apiUrl]);

	const removePasskey = useCallback(
		async (id: string): Promise<void> => {
			await request(`${apiUrl}/passkeys/${encodeURIComponent(id)}`, {
				method: "DELETE",
			});
		},
		[apiUrl],
	);

	const listIdentities = useCallback(async (): Promise<PloyIdentity[]> => {
		const data = await request<{ identities: PloyIdentity[] }>(
			`${apiUrl}/identities`,
		);
		return data.identities;
	}, [apiUrl]);

	const unlinkIdentity = useCallback(
		async (id: string): Promise<void> => {
			await request(`${apiUrl}/identities/${encodeURIComponent(id)}`, {
				method: "DELETE",
			});
		},
		[apiUrl],
	);

	const signOut = useCallback(async (): Promise<void> => {
		try {
			await request(`${apiUrl}/signout`, { method: "POST", body: "{}" });
		} catch {
			// Ignore errors during sign out
		}
		setUser(null);
	}, [apiUrl]);

	const value: AuthContextValue = {
		user,
		isLoading,
		isAuthenticated: !!user,
		config,
		redirectError,
		signUp,
		signIn,
		requestPasswordReset,
		resetPassword,
		sendMagicLink,
		sendEmailCode,
		verifyEmailCode,
		changePassword,
		resendVerification,
		signInWithProvider,
		signInWithPasskey,
		signUpWithPasskey,
		addPasskey,
		listPasskeys,
		removePasskey,
		listIdentities,
		unlinkIdentity,
		appearance,
		apiUrl,
		signOut,
	};

	return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
	const context = useContext(AuthContext);
	if (!context) {
		throw new Error("useAuth must be used within an AuthProvider");
	}
	return context;
}

/**
 * Component-level appearance wins over the provider default, variable by
 * variable.
 */
export function mergeAppearance(
	base: AuthAppearance | undefined,
	override: AuthAppearance | undefined,
): AuthAppearance | undefined {
	if (!base) {
		return override;
	}
	if (!override) {
		return base;
	}
	return {
		...base,
		...override,
		variables: { ...base.variables, ...override.variables },
	};
}
