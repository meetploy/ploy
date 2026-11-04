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
