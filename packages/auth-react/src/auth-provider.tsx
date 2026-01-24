"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useState,
} from "react";

import type {
	AuthContextValue,
	AuthResponse,
	PloyUser,
	RefreshResponse,
} from "./types.js";
import type { ReactNode } from "react";

const AuthContext = createContext<AuthContextValue | null>(null);

const TOKEN_STORAGE_KEY = "ploy_auth_tokens";

interface StoredTokens {
	accessToken: string;
	refreshToken: string;
}

function getStoredTokens(): StoredTokens | null {
	if (typeof window === "undefined") {
		return null;
	}
	try {
		const stored = localStorage.getItem(TOKEN_STORAGE_KEY);
		return stored ? (JSON.parse(stored) as StoredTokens) : null;
	} catch {
		return null;
	}
}

function setStoredTokens(tokens: StoredTokens | null): void {
	if (typeof window === "undefined") {
		return;
	}
	if (tokens) {
		localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(tokens));
	} else {
		localStorage.removeItem(TOKEN_STORAGE_KEY);
	}
}

interface AuthProviderProps {
	children: ReactNode;
	/**
	 * Base URL for auth API.
	 * In development with `initPloyForDev()`, this is automatically set via
	 * NEXT_PUBLIC_PLOY_AUTH_URL environment variable.
	 * In production (deployed to Ploy), defaults to /_ploy/auth.
	 */
	apiUrl?: string;
}

function getDefaultApiUrl(): string {
	// Check for dev environment variable set by initPloyForDev()
	if (
		typeof process !== "undefined" &&
		process.env?.NEXT_PUBLIC_PLOY_AUTH_URL
	) {
		return process.env.NEXT_PUBLIC_PLOY_AUTH_URL;
	}
	// Default to the deployed Ploy auth route
	return "/_ploy/auth";
}

export function AuthProvider({
	children,
	apiUrl = getDefaultApiUrl(),
}: AuthProviderProps) {
	const [user, setUser] = useState<PloyUser | null>(null);
	const [accessToken, setAccessToken] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(true);

	const fetchUser = useCallback(
		async (token: string): Promise<PloyUser | null> => {
			try {
				const response = await fetch(`${apiUrl}/me`, {
					headers: {
						Authorization: `Bearer ${token}`,
					},
				});

				if (!response.ok) {
					return null;
				}

				const data = (await response.json()) as { user: PloyUser };
				return data.user;
			} catch {
				return null;
			}
		},
		[apiUrl],
	);

	const refreshSession = useCallback(async (): Promise<void> => {
		const tokens = getStoredTokens();
		if (!tokens?.refreshToken) {
			setIsLoading(false);
			return;
		}

		try {
			const response = await fetch(`${apiUrl}/refresh`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ refreshToken: tokens.refreshToken }),
			});

			if (!response.ok) {
				setStoredTokens(null);
				setUser(null);
				setAccessToken(null);
				setIsLoading(false);
				return;
			}

			const data = (await response.json()) as RefreshResponse;
			setStoredTokens({
				accessToken: data.accessToken,
				refreshToken: data.refreshToken,
			});
			setAccessToken(data.accessToken);

			const fetchedUser = await fetchUser(data.accessToken);
			setUser(fetchedUser);
		} catch {
			setStoredTokens(null);
			setUser(null);
			setAccessToken(null);
		} finally {
			setIsLoading(false);
		}
	}, [apiUrl, fetchUser]);

	useEffect(() => {
		const tokens = getStoredTokens();
		if (tokens?.accessToken) {
			setAccessToken(tokens.accessToken);
			fetchUser(tokens.accessToken).then((fetchedUser) => {
				if (fetchedUser) {
					setUser(fetchedUser);
					setIsLoading(false);
				} else {
					// Token expired, try refreshing
					refreshSession();
				}
			});
		} else {
			setIsLoading(false);
		}
	}, [fetchUser, refreshSession]);

	const signUp = useCallback(
		async (
			email: string,
			password: string,
			metadata?: Record<string, unknown>,
		): Promise<AuthResponse> => {
			const response = await fetch(`${apiUrl}/signup`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ email, password, metadata }),
			});

			if (!response.ok) {
				const errorData = await response.json();
				throw new Error(
					(errorData as { error?: string; message?: string }).error ||
						(errorData as { message?: string }).message ||
						"Sign up failed",
				);
			}

			const data = (await response.json()) as AuthResponse;
			setStoredTokens({
				accessToken: data.accessToken,
				refreshToken: data.refreshToken,
			});
			setAccessToken(data.accessToken);
			setUser(data.user);

			return data;
		},
		[apiUrl],
	);

	const signIn = useCallback(
		async (email: string, password: string): Promise<AuthResponse> => {
			const response = await fetch(`${apiUrl}/signin`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ email, password }),
			});

			if (!response.ok) {
				const errorData = await response.json();
				throw new Error(
					(errorData as { error?: string; message?: string }).error ||
						(errorData as { message?: string }).message ||
						"Sign in failed",
				);
			}

			const data = (await response.json()) as AuthResponse;
			setStoredTokens({
				accessToken: data.accessToken,
				refreshToken: data.refreshToken,
			});
			setAccessToken(data.accessToken);
			setUser(data.user);

			return data;
		},
		[apiUrl],
	);

	const signOut = useCallback(async (): Promise<void> => {
		const tokens = getStoredTokens();
		if (tokens?.refreshToken) {
			try {
				await fetch(`${apiUrl}/signout`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ refreshToken: tokens.refreshToken }),
				});
			} catch {
				// Ignore errors during sign out
			}
		}

		setStoredTokens(null);
		setUser(null);
		setAccessToken(null);
	}, [apiUrl]);

	const value: AuthContextValue = {
		user,
		isLoading,
		isAuthenticated: !!user,
		accessToken,
		signUp,
		signIn,
		signOut,
		refreshSession,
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
