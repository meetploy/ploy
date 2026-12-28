import type { ExecutionContext } from "./ploy.js";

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

	/**
	 * How each of the given users can sign in, looked up by user ID without a
	 * session, for server code such as an admin screen. Never reachable from
	 * the browser.
	 * @param userIds Up to 100 user IDs
	 * @returns One entry per known user, in no particular order; unknown IDs
	 * are left out
	 */
	getSignInMethods: (userIds: string[]) => Promise<PloyUserSignInMethods[]>;

	/**
	 * Create an account with an email address and a password for the visitor
	 * your server code is serving.
	 *
	 * With `options`, this does what a sign-up on `/_ploy/auth/signup` does: it
	 * sends the verification email, whose link points to the host your worker
	 * is served on, and the limits for sign-ups and auth emails count for `ip`.
	 * Without `options`, as before, it sends no verification email and all
	 * callers share the sign-up limit of an unknown address.
	 *
	 * The browser challenge is not asked for: check visitors yourself if you
	 * need one. Runs the `beforeSignUp` hook with `ip`.
	 * @param metadata Custom metadata stored with the user, up to 1 KB
	 * @throws An error with `status` and `code`, e.g. 409 `user_exists`, 400
	 * `weak_password` or 429 `rate_limited`
	 */
	signup: (
		email: string,
		password: string,
		metadata?: Record<string, unknown>,
		options?: PloyAuthSignUpOptions,
	) => Promise<PloyAuthSignUpResult>;

	/**
	 * Sign a visitor in with their email address and password. The limit for
	 * sign-in attempts counts for `ip`; the limit per email address holds
	 * whatever address you pass. Runs the `beforeSignIn` hook with `ip`.
	 * @throws An error with `status` and `code`, e.g. 401
	 * `invalid_credentials` for a wrong password and an unknown address alike,
	 * 403 `email_not_verified` or 429 `rate_limited`
	 */
	signin: (
		email: string,
		password: string,
		options?: PloyAuthPasswordSignInOptions,
	) => Promise<PloyAuthPasswordSignInResult>;

	/**
	 * Email a visitor a 6-digit sign-in code. Resolves the same way whether or
	 * not the address has an account. The limits for auth emails count for `ip`
	 * and for the email address. With sign-in links on, the email also carries
	 * a link to the host your worker is served on.
	 *
	 * The browser challenge is not asked for: check visitors yourself if you
	 * need one.
	 * @throws An error with `status` and `code`, e.g. 429 `rate_limited` or 403
	 * `email_code_disabled`
	 */
	requestEmailCode: (
		email: string,
		options?: PloyAuthEmailCodeOptions,
	) => Promise<void>;

	/**
	 * Sign in with a code from `requestEmailCode`, creating the account when
	 * sign-ups are on. Returns a token pair instead of setting a cookie. Runs
	 * the `beforeSignUp` hook for a new account and `beforeSignIn` for an
	 * existing one, with `ip`.
	 * @throws An error with `status` and `code`, e.g. 400 `invalid_code`, 400
	 * `too_many_attempts` or 429 `rate_limited`
	 */
	verifyEmailCode: (
		email: string,
		code: string,
		options?: PloyAuthRequestOptions,
	) => Promise<{ user: PloyUser; session: PloyAuthSession }>;

	/**
	 * Email a visitor a link to choose a new password, on the host your worker
	 * is served on. Resolves the same way whether or not the address has an
	 * account. The limits for auth emails count for `ip` and for the email
	 * address.
	 * @throws An error with `status` and `code`, e.g. 429 `rate_limited`
	 */
	requestPasswordReset: (
		email: string,
		options?: PloyAuthRedirectOptions,
	) => Promise<void>;

	/**
	 * Set a new password with the `token` from the link of a password reset
	 * email. Ends every session of the user and signs nobody in.
	 * @throws An error with `status` and `code`, e.g. 400 `invalid_token`, 400
	 * `weak_password` or 429 `rate_limited`
	 */
	resetPassword: (
		token: string,
		password: string,
		options?: PloyAuthRequestOptions,
	) => Promise<void>;

	/**
	 * Sign in with an ID token from Sign in with Apple or Google Sign-In on a
	 * native app. The token's signature, issuer, audience, expiry and nonce
	 * are verified, and each token signs in only once. Returns a token pair
	 * instead of setting a cookie.
	 * @param input The provider's ID token and what the app sent with it
	 * @param options The IP address of the app's request, for rate limits
	 * @throws An error with `status` and `code` when the token is refused
	 */
	signInWithIdToken: (
		input: PloyIdTokenSignInInput,
		options?: PloyAuthRequestOptions,
	) => Promise<PloyAuthSignInResult>;

	/**
	 * Trade a refresh token for a new token pair. The old refresh token and
	 * access token stop working. A refresh token used twice revokes the
	 * session, except for a retry within 10 seconds, which gets the same pair.
	 * @throws An error with `status` 401 and `code` `invalid_grant` or
	 * `refresh_token_reused` when the session cannot be refreshed
	 */
	refreshSession: (
		refreshToken: string,
		options?: PloyAuthRequestOptions,
	) => Promise<PloyAuthSession>;

	/**
	 * End the session of an access or refresh token. Unknown tokens are
	 * ignored.
	 */
	revokeSession: (token: string) => Promise<void>;

	/**
	 * Start a token session for a user your server code has authenticated,
	 * e.g. after its own email-code check. Runs the `beforeSignIn` hook with
	 * method `server`. Never reachable from the browser.
	 */
	issueSession: (
		userId: string,
		options?: PloyAuthRequestOptions,
	) => Promise<{ user: PloyUser; session: PloyAuthSession }>;

	/**
	 * Delete a user with their sessions, identities and passkeys. With
	 * `revokeProviderTokens`, the user's grants at Apple and Google are
	 * revoked first, which Apple requires when an account is deleted. Never
	 * reachable from the browser.
	 * @returns The providers whose grants were revoked
	 */
	deleteUser: (
		userId: string,
		options?: { revokeProviderTokens?: boolean },
	) => Promise<{ revokedProviders: PloyAuthProvider[] }>;
}

/** Providers that support native ID-token sign-in. */
export type PloyIdTokenProvider = "apple" | "google";

export interface PloyIdTokenSignInInput {
	provider: PloyIdTokenProvider;
	/** The ID token (JWT) the provider's native SDK returned. */
	idToken: string;
	/**
	 * The raw nonce the app generated. Apple's token carries its SHA-256;
	 * Google's carries it as passed.
	 */
	nonce?: string;
	/**
	 * Apple only: the authorization code returned with the credential. Ploy
	 * exchanges it for the refresh token it needs to revoke the user's
	 * consent when the account is deleted.
	 */
	authorizationCode?: string;
	/**
	 * Apple only: the name the app received with the first credential. Not
	 * signed by Apple, so it is only used to name a new account.
	 */
	name?: string;
	/**
	 * Link the provider account to the signed-in user instead. The session
	 * must have signed in within the last 10 minutes.
	 */
	link?: { sessionToken: string };
}

export interface PloyAuthRequestOptions {
	/**
	 * The visitor's IP address, for the limits per address, sign-up screening
	 * and hooks: `request.headers.get("X-Real-IP")` of the request your worker
	 * is serving. IPv6 addresses share the limits of their /64. Without it, or
	 * with a value that is not one IP address, the call counts for one bucket
	 * that all such calls of the project share, and hooks get `ip: null`.
	 */
	ip?: string | null;
}

export interface PloyAuthRedirectOptions extends PloyAuthRequestOptions {
	/** Where the link in the email leads in the end: a path or URL of your app. */
	redirect?: string;
}

export interface PloyAuthEmailCodeOptions extends PloyAuthRedirectOptions {
	/** Stored with the user if the code creates the account, up to 1 KB. */
	metadata?: Record<string, unknown>;
}

export interface PloyAuthPasswordSignInOptions extends PloyAuthRequestOptions {
	/**
	 * Pass `token` to get a token pair. A binding call cannot set the session
	 * cookie, so without it you only learn that the password was right.
	 */
	transport?: "token";
}

export interface PloyAuthSignUpOptions extends PloyAuthRedirectOptions {
	/** Pass `token` to get a token pair for the new user. */
	transport?: "token";
}

export interface PloyAuthPasswordSignInResult {
	user: PloyUser;
	/** Present with `transport: "token"`. */
	session?: PloyAuthSession;
}

export interface PloyAuthSignUpResult extends PloyAuthPasswordSignInResult {
	/** The user has to verify the address first; there is no session yet. */
	emailVerificationRequired?: true;
}

/** A native session's token pair. Times are ISO 8601. */
export interface PloyAuthSession {
	/**
	 * Send as `Authorization: Bearer <accessToken>`. A JWT whose `exp` is
	 * the access token expiry.
	 */
	accessToken: string;
	accessExpiresAt: string;
	/** Opaque; rotates on every refresh. */
	refreshToken: string;
	/** When the session ends unless it is refreshed before. */
	refreshExpiresAt: string;
}

export interface PloyAuthSignInResult {
	user: PloyUser;
	/** Whether this sign-in created the account. */
	newUser: boolean;
	session: PloyAuthSession;
}

/** The sign-in methods a user has set up, from `getSignInMethods`. */
export interface PloyUserSignInMethods {
	userId: string;
	/** Whether the account has a password */
	password: boolean;
	/** Linked social providers, sorted and without duplicates */
	providers: PloyAuthProvider[];
	/** Number of registered passkeys */
	passkeys: number;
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

/** How a user signed up or signed in. */
export type AuthMethod =
	| "password"
	| "oauth"
	| "magic_link"
	| "email_code"
	| "passkey"
	/** A session minted by the app's server code with `issueSession`. */
	| "server";

/** Social sign-in providers. */
export type AuthProvider = "google" | "apple" | "github";

/** Fields every auth hook event carries. */
export interface AuthHookEventBase {
	/** Unique per event and stable across retries, for deduplication. */
	id: string;
	/** ISO 8601 timestamp of when the event happened. */
	occurredAt: string;
	/** The client's IP address, when known. */
	ip: string | null;
}

export interface BeforeSignUpEvent extends AuthHookEventBase {
	email: string;
	/** The metadata the account will be created with. */
	metadata: Record<string, unknown> | null;
	method: AuthMethod;
	/** The social provider for `method: "oauth"`, otherwise null. */
	provider: AuthProvider | null;
}

export interface BeforeSignInEvent extends AuthHookEventBase {
	user: PloyUser;
	method: AuthMethod;
	provider: AuthProvider | null;
}

/** Refuses the sign-up or sign-in; `message` is shown to the user. */
export interface AuthHookRejection {
	allow: false;
	message?: string;
}

/**
 * Return nothing to allow the sign-up, `false` or a rejection to refuse it,
 * or `metadata` to create the account with different metadata.
 */
export type BeforeSignUpResult =
	| undefined
	| null
	| boolean
	| AuthHookRejection
	| { allow?: true; metadata?: Record<string, unknown> | null };

/** Return nothing to allow the sign-in, `false` or a rejection to refuse it. */
export type BeforeSignInResult = undefined | null | boolean | AuthHookRejection;

export interface AfterSignUpEvent extends AuthHookEventBase {
	user: PloyUser;
	method: AuthMethod;
	provider: AuthProvider | null;
}

export interface AfterSignInEvent extends AuthHookEventBase {
	user: PloyUser;
	method: AuthMethod;
	provider: AuthProvider | null;
	/** Whether this sign-in created the account. */
	newUser: boolean;
}

export interface AfterSignOutEvent extends AuthHookEventBase {
	userId: string;
}

export interface AfterEmailVerifiedEvent extends AuthHookEventBase {
	user: PloyUser;
}

export interface AfterPasswordResetEvent extends AuthHookEventBase {
	user: PloyUser;
}

export interface AfterPasswordChangeEvent extends AuthHookEventBase {
	user: PloyUser;
	/** `set` when the account had no password before. */
	kind: "changed" | "set";
}

export interface AfterIdentityLinkedEvent extends AuthHookEventBase {
	user: PloyUser;
	provider: AuthProvider;
	/** The email address the provider shared, if any. */
	email: string | null;
}

export interface AfterIdentityRevokedEvent extends AuthHookEventBase {
	user: PloyUser;
	provider: AuthProvider;
	/** Why the provider ended the link, from its server notification. */
	reason: "consent-revoked" | "account-delete";
}

type AuthHook<TEvent, TResult, TEnv> = (
	event: TEvent,
	env: TEnv,
	ctx: ExecutionContext,
) => TResult | Promise<TResult>;

/**
 * Ploy Auth lifecycle hooks, exported as `auth` next to `fetch`. Before hooks
 * can refuse the action; after hooks are notifications that never block it.
 */
export interface AuthHooks<TEnv = unknown> {
	/** Runs before an account is created, for every sign-up method. */
	beforeSignUp?: AuthHook<BeforeSignUpEvent, BeforeSignUpResult, TEnv>;
	/** Runs before an existing user gets a session. */
	beforeSignIn?: AuthHook<BeforeSignInEvent, BeforeSignInResult, TEnv>;
	afterSignUp?: AuthHook<AfterSignUpEvent, void, TEnv>;
	afterSignIn?: AuthHook<AfterSignInEvent, void, TEnv>;
	afterSignOut?: AuthHook<AfterSignOutEvent, void, TEnv>;
	/** Runs once an email address is verified, including accounts created verified. */
	afterEmailVerified?: AuthHook<AfterEmailVerifiedEvent, void, TEnv>;
	afterPasswordReset?: AuthHook<AfterPasswordResetEvent, void, TEnv>;
	afterPasswordChange?: AuthHook<AfterPasswordChangeEvent, void, TEnv>;
	afterIdentityLinked?: AuthHook<AfterIdentityLinkedEvent, void, TEnv>;
	/**
	 * Runs when a provider reports that the user revoked the app's access or
	 * deleted their provider account. The identity and the user's sessions
	 * are already gone.
	 */
	afterIdentityRevoked?: AuthHook<AfterIdentityRevokedEvent, void, TEnv>;
}
