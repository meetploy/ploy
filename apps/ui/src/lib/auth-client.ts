import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";
import { useMemo } from "react";

import { useAppConfig } from "./config";

// React hook to get the auth client
export function useAuthClient() {
	const config = useAppConfig();

	return useMemo(() => {
		// Ensure apiUrl doesn't have trailing slash for OAuth compatibility
		const normalizedApiUrl = config.apiUrl.replace(/\/$/, "");
		return createAuthClient({
			baseURL: `${normalizedApiUrl}/auth`,
			plugins: [passkeyClient()],
		});
	}, [config.apiUrl]);
}

// React hook for auth methods
export function useAuth() {
	const authClient = useAuthClient();

	return useMemo(
		() => ({
			signIn: authClient.signIn,
			linkSocial: authClient.linkSocial,
			signUp: authClient.signUp,
			signOut: authClient.signOut,
			useSession: authClient.useSession,
			getSession: authClient.getSession,
			requestPasswordReset: authClient.requestPasswordReset,
			resetPassword: authClient.resetPassword,
		}),
		[authClient],
	);
}
