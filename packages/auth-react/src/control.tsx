"use client";

import { useAuth } from "./auth-provider.js";

import type { ReactNode } from "react";

/** Renders its children only when a user is signed in. */
export function SignedIn({ children }: { children: ReactNode }) {
	const { isLoading, isAuthenticated } = useAuth();
	return !isLoading && isAuthenticated ? <>{children}</> : null;
}

/** Renders its children only when no user is signed in. */
export function SignedOut({ children }: { children: ReactNode }) {
	const { isLoading, isAuthenticated } = useAuth();
	return !isLoading && !isAuthenticated ? <>{children}</> : null;
}
