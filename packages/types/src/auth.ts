/**
 * Ploy Auth binding interface.
 * Available in deployed workers when auth is enabled via ploy.yaml.
 */
export interface PloyAuth {
	/**
	 * Check the token and its database session, returning the user when valid.
	 * Extends a due sliding session in the database, but cannot renew browser cookies.
	 * Use the Next.js auth middleware or a browser /_ploy/auth/me request for cookie renewal.
	 * @param token The session token to verify
	 * @returns The user, or null for an expired, revoked, or invalid session
	 */
	getUser: (token: string) => Promise<PloyUser | null>;

	/**
	 * Check the token and its database session, including revocation and expiry.
	 * Like getUser(), extends a due sliding session without renewing browser cookies.
	 * @param token The session token to verify
	 * @returns true only while both the token and database session are valid
	 */
	verifyToken: (token: string) => Promise<boolean>;

	/**
	 * The signed-in user's access token for a social provider, for calling the
	 * provider's API from server code. Expired tokens are refreshed when the
	 * provider issued a refresh token. Never reachable from the browser.
	 * @param token The user's session token
	 * @param provider The social provider the user signed in with
	 * @returns The token, or null when the session is invalid, the user has not
	 * signed in with the provider, or must sign in with it again
	 */
	getProviderToken: (
		token: string,
		provider: PloyAuthProvider,
	) => Promise<PloyProviderToken | null>;
}

/** Social sign-in providers of Ploy Auth. */
export type PloyAuthProvider = "google" | "apple" | "github";

/** A provider access token returned by `getProviderToken`. */
export interface PloyProviderToken {
	provider: PloyAuthProvider;
	/** Send as `Authorization: Bearer <accessToken>` to the provider's API. */
	accessToken: string;
	/** ISO 8601 expiry, or null when the token does not expire */
	expiresAt: string | null;
	/** Scopes the user granted */
	scopes: string[];
	/**
	 * Configured scopes the user has not granted yet, e.g. after the scopes
	 * were changed. Send the user through the provider's sign-in again.
	 */
	missingScopes: string[];
}

/**
 * User object returned by Ploy Auth.
 */
export interface PloyUser {
	/** Unique user identifier */
	id: string;
	/** User's email address */
	email: string;
	/** Whether the user's email has been verified */
	emailVerified: boolean;
	/** Whether the account has a password (false for sign-in link, passkey, and social-only accounts) */
	hasPassword: boolean;
	/** ISO 8601 timestamp of when the user was created */
	createdAt: string;
	/** ISO 8601 timestamp of when the user was last updated */
	updatedAt: string;
	/** Custom metadata stored with the user */
	metadata: Record<string, unknown> | null;
}
