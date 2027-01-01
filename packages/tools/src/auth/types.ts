import type { AuthAnalyticsRuntime } from "./analytics.js";
import type { AuthHooksRuntime } from "./hooks.js";
import type { AuthEmailTemplates } from "@meetploy/shared";

export {
	AUTH_EMAIL_KINDS,
	AUTH_EMAIL_PLACEHOLDERS,
	AUTH_EMAIL_TEMPLATE_LIMITS,
	isAuthEmailKind,
	type AuthEmailKind,
	type AuthEmailTemplate,
	type AuthEmailTemplates,
} from "@meetploy/shared";

export const AUTH_PROVIDER_IDS = ["google", "apple", "github"] as const;

export type AuthProviderId = (typeof AUTH_PROVIDER_IDS)[number];

export function isAuthProviderId(value: string): value is AuthProviderId {
	return (AUTH_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * Minimal async SQL surface the auth engine needs. Production backs it with the
 * project's database service, the emulator with a local SQLite file.
 */
export interface AuthStore {
	query: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
	execute: (sql: string, params?: unknown[]) => Promise<void>;
	/**
	 * Run a write that has the same effect when it runs twice. A store whose
	 * writes can stay unanswered sends it once more then. Missing uses `execute`.
	 */
	executeRepeatable?: (sql: string, params?: unknown[]) => Promise<void>;
	/** Run multi-statement DDL. */
	exec: (sql: string) => Promise<void>;
}

export interface AuthTables {
	users: string;
	sessions: string;
	identities: string;
	passkeys: string;
	/** Single-use email credentials and short-lived provider-refresh leases. */
	tokens: string;
	/** Rotating refresh tokens of native (token transport) sessions. */
	refreshTokens: string;
}

export interface OAuthCredentials {
	clientId: string;
	/** Client secret. For Apple this is the PKCS#8 private key (.p8 contents). */
	clientSecret: string;
	/** Apple only: the Apple Developer team ID. */
	teamId?: string | null;
	/** Apple only: the key ID of the Sign in with Apple private key. */
	keyId?: string | null;
	/** Scopes requested in addition to the ones identity needs. */
	scopes?: string[] | null;
	/**
	 * Client IDs accepted as the `aud` of a native ID token besides
	 * `clientId`, e.g. the iOS bundle ID for Apple.
	 */
	audiences?: string[] | null;
	/** Google only: client IDs accepted as the `azp` of a native ID token. */
	authorizedParties?: string[] | null;
	/** Refuse native ID tokens sent without a nonce. */
	requireNonce?: boolean | null;
}

export interface AuthSettings {
	passwordEnabled: boolean;
	passkeyEnabled: boolean;
	/**
	 * Sign in with a one-time link sent by email. Only available while an email
	 * sender is configured.
	 */
	magicLinkEnabled: boolean;
	/**
	 * Sign in with a 6-digit one-time code sent by email. Only available while
	 * an email sender is configured.
	 */
	emailCodeEnabled: boolean;
	allowSignups: boolean;
	requireName: boolean;
	/**
	 * Let new accounts register with sub-addresses like `name+tag@example.com`.
	 * Missing allows them; existing accounts can always sign in.
	 */
	allowPlusAddresses?: boolean;
	/**
	 * Refuse new accounts on the domains `AuthRuntime.blockedEmailDomains`
	 * returns, and their subdomains. Missing does not block.
	 */
	blockDisposableEmails?: boolean;
	/**
	 * The project's own blocked registration domains, refused with their
	 * subdomains whatever `blockDisposableEmails` says.
	 */
	blockedEmailDomains?: readonly string[];
	/**
	 * Refuse sign-ups, and first email verifications, from client IPs
	 * `AuthRuntime.isAbusiveIp` reports. Missing does not block.
	 */
	blockAbusiveIps?: boolean;
	/**
	 * Addresses (`jane@example.com`) and whole domains (`@example.com`) that
	 * skip every sign-up screen and the verification IP check.
	 */
	allowedSignupEmails?: readonly string[];
	/** Record every sign-in of a user, see `recordSignIn`. Missing does not. */
	signInRecords?: boolean;
	/** Session lifetime in seconds. */
	sessionExpiry: number;
	/**
	 * Seconds after which a used session is extended to `sessionExpiry` from
	 * now. 0 keeps the expiry fixed at sign-in. Defaults to one day.
	 */
	sessionUpdateAge?: number;
	/**
	 * Longest a session may be extended to, in seconds after sign-in. Null or
	 * missing allows up to `MAX_SESSION_LIFETIME`.
	 */
	sessionMaxLifetime?: number | null;
	/**
	 * Seconds `/me` may answer from a signed cookie without reading the
	 * database. Revocation elsewhere takes up to this long. 0 disables it.
	 */
	sessionCookieCacheMaxAge?: number;
	/**
	 * Seconds a native access token is valid before it must be refreshed.
	 * Defaults to one hour.
	 */
	accessTokenTtl?: number;
	/**
	 * Refuse password sign-in until the email address is verified. Only
	 * enforced while an email sender is configured.
	 */
	requireEmailVerification: boolean;
	/**
	 * Sign in from the email verification link only in the browser that signed
	 * up; elsewhere the link asks for a click and only verifies the address. Off,
	 * the first browser to open the link is signed in.
	 */
	verificationLinkSameBrowser?: boolean;
	/** Enabled social providers with their credentials. */
	providers: Partial<Record<AuthProviderId, OAuthCredentials>>;
	/** Per-email wording overrides. */
	emailTemplates?: AuthEmailTemplates | null;
}

export interface AuthEmailMessage {
	to: string;
	subject: string;
	html: string;
	text: string;
}

/** Delivers auth emails (verification, password reset) for one project. */
export interface AuthEmailSender {
	send: (message: AuthEmailMessage) => Promise<void>;
}

export interface RateLimitResult {
	allowed: boolean;
	/** Seconds until the window resets. */
	retryAfter: number;
	/** The counter could not be read, so `allowed` is only a default. */
	unavailable?: boolean;
}

export interface RateLimiter {
	hit: (
		key: string,
		limit: number,
		windowSeconds: number,
	) => Promise<RateLimitResult>;
}

export type SignInResult =
	| "success"
	| "wrong_password"
	/** No account with a password has this email address. */
	| "unknown_email"
	/** A rate limit, an unverified address or the app's hook said no. */
	| "refused";

/** How one password sign-in ended, for counting. */
export interface SignInAttempt {
	result: SignInResult;
	email: string | null;
	/**
	 * The visitor's address; app servers may pass any address they like. Null
	 * when the project keeps no request logs.
	 */
	clientIp: string | null;
	/** Whether the platform's edge saw `clientIp` itself. */
	seenByEdge: boolean;
}

/**
 * Everything the auth routes need to serve one request for one project.
 */
export interface AuthRuntime {
	/** Namespace for rate-limit keys, e.g. the project id. */
	scope: string;
	store: AuthStore;
	/** Identifies the backing database, e.g. its id, for schema bookkeeping. */
	schemaKey?: string;
	tables: AuthTables;
	/** Per-project signing secret for session and flow tokens. */
	secret: string;
	settings: AuthSettings;
	/** Absolute URL the auth routes are served from, e.g. https://app.com/_ploy/auth */
	authBaseUrl: string | null;
	/** Origin of the application pages, e.g. https://app.com */
	appOrigin: string | null;
	/** Whether a browser origin may start passkey or OAuth flows. */
	isAllowedAppOrigin: (origin: string) => boolean;
	/**
	 * Parent domain every auth cookie is scoped to, so one session is valid on
	 * all of its subdomains. Must already be validated for this project and
	 * contain the request host. It is also the passkey relying party ID, and
	 * sibling origins under it may call the auth routes with credentials.
	 */
	cookieDomain?: string | null;
	clientIp: string | null;
	/** The visitor's browser, when the request came from it. */
	userAgent?: string | null;
	/** Request logs of the project are off: only the limits use the address. */
	anonymous?: boolean;
	secureCookies: boolean;
	rateLimiter: RateLimiter;
	/** Displayed on hosted pages, in passkey prompts and in auth emails. */
	rpName: string;
	/** Sends auth emails. Null or missing when email is not configured. */
	email?: AuthEmailSender | null;
	/**
	 * Told how each password sign-in ended. Must return at once and never
	 * decides anything: the response is the same with and without it.
	 */
	onSignInAttempt?: (attempt: SignInAttempt) => void;
	/** Reports a failed send; auth requests never fail because of one. */
	onEmailError?: (error: unknown, kind: string) => void;
	fetch?: typeof fetch;
	analytics?: AuthAnalyticsRuntime;
	/** The deployment's `auth` hooks. Null or missing when hooks are off. */
	hooks?: AuthHooksRuntime | null;
	/** Validated configured domain, including for binding calls without a public host. */
	validatedCookieDomain?: string | null;
	/**
	 * Platform-wide blocked registration domains, read only while a sign-up
	 * checks `settings.blockDisposableEmails`.
	 */
	blockedEmailDomains?: () => Promise<readonly string[]>;
	/**
	 * Whether a new account's email domain is disposable beyond the blocked
	 * domains, e.g. because its mail servers belong to a throwaway-inbox
	 * service. Asked only while `settings.blockDisposableEmails` is on; must
	 * not throw, and should answer false when it cannot tell.
	 */
	isDisposableEmailDomain?: (
		domain: string,
		blockedDomains: readonly string[],
	) => Promise<boolean>;
	/**
	 * Whether a client IP has an abusive reputation. Asked only while
	 * `settings.blockAbusiveIps` is on; must not throw, and should answer
	 * false when it cannot tell.
	 */
	isAbusiveIp?: (ip: string) => Promise<boolean>;
	/**
	 * A human-verification challenge, e.g. Cloudflare Turnstile, that browser
	 * requests sending email to a typed-in address must pass: sign-up,
	 * verification resends and sign-in emails. Null or missing when off.
	 */
	humanChallenge?: {
		/** Public key the browser renders the widget with. */
		siteKey: string;
		/** Whether a widget token is valid; must not throw. */
		verify: (token: string, clientIp: string | null) => Promise<boolean>;
		/**
		 * Whether a request without a token is refused, e.g. only once the
		 * app's pages render the widget; must not throw. Missing refuses.
		 */
		enforced?: () => Promise<boolean>;
	} | null;
	/** JWKS URLs replacing the providers' own, for the local emulator only. */
	jwksUrls?: Partial<Record<"google" | "apple", string>>;
	/** Reports a non-fatal problem, e.g. a failed provider code exchange. */
	onWarning?: (message: string, details: Record<string, unknown>) => void;
}

export interface StoredUser {
	id: string;
	email: string;
	email_verified: number;
	password_hash: string | null;
	created_at: string;
	updated_at: string;
	metadata: string | null;
	/** 1 once an admin vouched for the account; missing on older rows. */
	screening_exempt?: number;
}

export interface PublicUser {
	id: string;
	email: string;
	emailVerified: boolean;
	/** Whether the account has a password, so a change must confirm it. */
	hasPassword: boolean;
	createdAt: string;
	updatedAt: string;
	metadata: Record<string, unknown> | null;
}
