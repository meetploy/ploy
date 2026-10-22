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
	};
	if (!response.ok) {
		const message =
			typeof data.error === "string"
				? data.error
				: typeof data.message === "string"
					? data.message
					: fallbackError;
		throw new Error(message);
	}
	return data;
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
		): Promise<PloyUser> => {
			const data = await request<{ user: PloyUser }>(
				`${apiUrl}/signup`,
				{
					method: "POST",
					body: JSON.stringify({ email, password, metadata }),
				},
				"Sign up failed",
			);
			setUser(data.user);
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
		signInWithProvider,
		signInWithPasskey,
		signUpWithPasskey,
		addPasskey,
		listPasskeys,
		removePasskey,
		listIdentities,
		unlinkIdentity,
		appearance,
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
