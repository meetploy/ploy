/**
 * Ploy Auth binding interface.
 * Available in deployed workers when auth is enabled via ploy.yaml.
 */
export interface PloyAuth {
	/**
	 * Verify an access token and return the user if valid.
	 * @param token The JWT access token to verify
	 * @returns The user object if token is valid, null otherwise
	 */
	getUser: (token: string) => Promise<PloyUser | null>;

	/**
	 * Verify that a token signature is valid without fetching user data.
	 * @param token The JWT access token to verify
	 * @returns true if token signature is valid and not expired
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
