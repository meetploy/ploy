"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useState,
} from "react";

import type { AuthContextValue, PloyUser } from "./types.js";
import type { ReactNode } from "react";

const AuthContext = createContext<AuthContextValue | null>(null);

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
	const [isLoading, setIsLoading] = useState(true);

	const fetchUser = useCallback(async (): Promise<PloyUser | null> => {
		try {
			const response = await fetch(`${apiUrl}/me`, {
				credentials: "include",
			});

			if (!response.ok) {
				return null;
			}

			const data = (await response.json()) as { user: PloyUser };
			return data.user;
		} catch {
			return null;
		}
	}, [apiUrl]);

	const refreshSession = useCallback(async (): Promise<void> => {
		try {
			const response = await fetch(`${apiUrl}/refresh`, {
				method: "POST",
				credentials: "include",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({}),
			});

			if (!response.ok) {
				setUser(null);
				setIsLoading(false);
				return;
			}

			const fetchedUser = await fetchUser();
			setUser(fetchedUser);
		} catch {
			setUser(null);
		} finally {
			setIsLoading(false);
		}
	}, [apiUrl, fetchUser]);

	useEffect(() => {
		// Check if we have a valid session via cookies
		fetchUser().then((fetchedUser) => {
			if (fetchedUser) {
				setUser(fetchedUser);
				setIsLoading(false);
			} else {
				// Try refreshing the session
				refreshSession();
			}
		});
	}, [fetchUser, refreshSession]);

	const signUp = useCallback(
		async (
			email: string,
			password: string,
			metadata?: Record<string, unknown>,
		): Promise<PloyUser> => {
			const response = await fetch(`${apiUrl}/signup`, {
				method: "POST",
				credentials: "include",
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

			const data = (await response.json()) as { user: PloyUser };
			setUser(data.user);

			return data.user;
		},
		[apiUrl],
	);

	const signIn = useCallback(
		async (email: string, password: string): Promise<PloyUser> => {
			const response = await fetch(`${apiUrl}/signin`, {
				method: "POST",
				credentials: "include",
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

			const data = (await response.json()) as { user: PloyUser };
			setUser(data.user);

			return data.user;
		},
		[apiUrl],
	);

	const signOut = useCallback(async (): Promise<void> => {
		try {
			await fetch(`${apiUrl}/signout`, {
				method: "POST",
				credentials: "include",
				headers: {
					"Content-Type": "application/json",
				},
				body: JSON.stringify({}),
			});
		} catch {
			// Ignore errors during sign out
		}

		setUser(null);
	}, [apiUrl]);

	const value: AuthContextValue = {
		user,
		isLoading,
		isAuthenticated: !!user,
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
