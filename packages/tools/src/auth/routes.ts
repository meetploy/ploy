import { createHmac, randomUUID } from "node:crypto";

import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
	type AuthenticationResponseJSON,
	type AuthenticatorTransportFuture,
	type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";

import {
	canonicalIp,
	clientIpRateLimitKey,
	emailAddressDomain,
	isAllowedSignupEmail,
	parseAuthScopes,
	SIGNUP_EMAIL_RESTRICTION_MESSAGES,
	SIGNUP_IP_BLOCKED_MESSAGE,
	signupEmailRestriction,
	supportsCustomAuthScopes,
} from "@meetploy/shared";

import { createAuthAnalyticsRoutes } from "./analytics.js";
import {
	isHostWithinDomain,
	cookieScope,
	clearCookie,
	clearPreviousCookieScope,
} from "./cookie-domain.js";
import {
	emailCodeMessage,
	magicLinkMessage,
	passwordChangedMessage,
	resetPasswordMessage,
	verifyEmailMessage,
} from "./emails.js";
import {
	accountChangedError,
	AuthHttpError,
	invalidCredentialsError,
} from "./errors.js";
import {
	AUTH_METADATA_MAX_BYTES,
	AuthHookFailedError,
	type AuthHookDecision,
} from "./hooks.js";
import {
	hostedPageHeaders,
	renderForgotPasswordPage,
	renderHostedPage,
	renderMagicLinkPage,
	renderResetPasswordPage,
	renderVerifiedPage,
	renderVerifyEmailPage,
} from "./hosted-pages.js";
import {
	IdTokenError,
	idTokenProfile,
	isIdTokenProvider,
	sanitizeClientName,
	verifyIdToken,
	type IdTokenProvider,
} from "./id-token.js";
import {
	exchangeNativeAppleCode,
	OAUTH_PROVIDERS,
	OAuthError,
	revokeProviderToken,
	type OAuthProfile,
	type OAuthTokens,
} from "./oauth.js";
import {
	hashPassword,
	normalizeEmail,
	validateEmail,
	validatePasswordStrength,
	verifyDummyPassword,
	verifyPassword,
} from "./password.js";
import { openProviderToken, sealProviderToken } from "./provider-tokens.js";
import {
	AUTH_RATE_LIMITS,
	type AuthRateLimitName,
	checkAuthEmailRateLimit,
} from "./rate-limit.js";
import { migrateAuthSchema } from "./schema.js";
import {
	clearSessionCache,
	clearSessionFresh,
	markNewSession,
	readSessionCache,
	refreshSession,
	sessionLifetime,
	writeSessionCache,
	type StoredSession,
	cookieSessionToken,
} from "./session.js";
import { deleteUserSignInRecords, recordSignIn } from "./sign-in-records.js";
import {
	endSession,
	findNativeSession,
	issueNativeSession,
	NativeSessionError,
	revokeSessionById,
	rotateRefreshToken,
	type NativeSessionTokens,
} from "./token-sessions.js";
import {
	createEmailCode,
	createEmailVerificationToken,
	createPasswordResetToken,
	createPendingVerificationToken,
	createSessionToken,
	EMAIL_VERIFICATION_TTL_SECONDS,
	EMAIL_CODE_LENGTH,
	EMAIL_CODE_MAX_ATTEMPTS,
	EMAIL_CODE_TTL_SECONDS,
	emailCodeMatches,
	FLOW_COOKIE,
	FLOW_TTL_SECONDS,
	hashEmailCode,
	hashToken,
	MAGIC_LINK_TTL_SECONDS,
	PENDING_VERIFICATION_COOKIE,
	randomId,
	SESSION_COOKIE,
	signFlow,
	verifyEmailVerificationToken,
	verifyFlow,
	verifyPasswordResetToken,
	verifyPendingVerificationToken,
	verifySessionToken,
	isCookieDomainTrusted,
	sessionCookieDomain,
	type SessionPayload,
} from "./tokens.js";
import {
	isAuthProviderId,
	type AuthEmailMessage,
	type AuthProviderId,
	type AuthRuntime,
	type OAuthCredentials,
	type PublicUser,
	type SignInAttempt,
	type SignInResult,
	type StoredUser,
} from "./types.js";
import { findUserOf, insertForUser } from "./user-rows.js";

import type { AuthAfterHookName, AuthBeforeHookName } from "@meetploy/shared";
import type { AuthHookEventBase, AuthMethod } from "@meetploy/types";
import type { Context } from "hono";

async function rateLimitEmailRequest(
	rt: AuthRuntime,
	email: string,
): Promise<void> {
	const result = await checkAuthEmailRateLimit(
		rt.rateLimiter,
		rt.scope,
		rt.clientIp,
		email,
	);
	if (!result.allowed) {
		throw new AuthHttpError(
			429,
			"Too many requests. Please try again later.",
			"rate_limited",
			{ "Retry-After": String(result.retryAfter) },
		);
	}
}

export { AuthHttpError };

export interface CreateAuthRoutesOptions {
	/** Build the per-request runtime (settings, store, secret, origins). */
	resolveRuntime: (c: Context) => Promise<AuthRuntime> | AuthRuntime;
}

export interface AuthEnv {
	Variables: {
		authRuntime: AuthRuntime;
		/** The error `handle` answered with, if any. */
		authError?: AuthHttpError;
		/** Set by `reportSignIn`. */
		signInAttempt: SignInTrace;
	};
}

type AuthContext = Context<AuthEnv>;

interface OAuthFlow {
	kind: "oauth";
	provider: AuthProviderId;
	state: string;
	codeVerifier: string;
	redirectTo: string;
}

interface PasskeyRegisterFlow {
	kind: "passkey-register";
	challenge: string;
	origin: string;
	userId: string;
	email: string;
	rpId: string;
	newUser: boolean;
	metadata: Record<string, unknown> | null;
}

interface PasskeyLoginFlow {
	kind: "passkey-login";
	challenge: string;
	origin: string;
	rpId: string;
}

interface StoredPasskey {
	id: string;
	user_id: string;
	public_key: string;
	counter: number;
	transports: string | null;
	device_type: string | null;
	backed_up: number;
	name: string | null;
	created_at: string;
	last_used_at: string | null;
}

interface StoredToken {
	id: string;
	purpose: string;
	token_hash: string;
	email: string;
	user_id: string | null;
	metadata: string | null;
	expires_at: string;
	used_at: string | null;
	created_at: string;
}

const MAGIC_LINK_PURPOSE = "magic_link";
const EMAIL_CODE_PURPOSE = "email_code";
/** Expired link tokens are kept this long before they are deleted. */
const EXPIRED_TOKEN_RETENTION_MS = 24 * 60 * 60 * 1000;
const ERROR_PARAM = "ploy_auth_error";
const CORS_METHODS = "GET, POST, PATCH, DELETE";
const CORS_HEADERS = "Content-Type, Authorization";
const STATUS_PARAM = "ploy_auth_status";

const SCHEMA_CHECK_TTL_MS = 5 * 60 * 1000;
const schemaReady = new Map<string, { ready: Promise<void>; at: number }>();

/**
 * Create the auth tables on first use. Re-checked every few minutes so a
 * database that was reset or rebound gets its tables back without a redeploy.
 */
function ensureSchema(rt: AuthRuntime): Promise<void> {
	const key = `${rt.scope}:${rt.schemaKey ?? ""}:${rt.tables.users}`;
	const cached = schemaReady.get(key);
	if (cached && Date.now() - cached.at < SCHEMA_CHECK_TTL_MS) {
		return cached.ready;
	}
	const ready = migrateAuthSchema(rt.store, rt.tables).catch(
		(error: unknown) => {
			schemaReady.delete(key);
			throw error;
		},
	);
	schemaReady.set(key, { ready, at: Date.now() });
	return ready;
}

function now(): string {
	return new Date().toISOString();
}

function parseMetadata(raw: string | null): Record<string, unknown> | null {
	if (!raw) {
		return null;
	}
	try {
		return JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function toPublicUser(user: StoredUser): PublicUser {
	return {
		id: user.id,
		email: user.email,
		emailVerified: user.email_verified === 1,
		hasPassword: Boolean(user.password_hash),
		createdAt: user.created_at,
		updatedAt: user.updated_at,
		metadata: parseMetadata(user.metadata),
	};
}

function errorBody(error: AuthHttpError) {
	return { error: error.message, message: error.message, code: error.code };
}

async function readJson(c: AuthContext): Promise<Record<string, unknown>> {
	const body = (await c.req.json().catch(() => null)) as unknown;
	return body && typeof body === "object" && !Array.isArray(body)
		? (body as Record<string, unknown>)
		: {};
}

function isFormPost(c: AuthContext): boolean {
	const type = c.req.header("Content-Type") ?? "";
	return (
		type.startsWith("application/x-www-form-urlencoded") ||
		type.startsWith("multipart/form-data")
	);
}

async function readForm(c: AuthContext): Promise<Record<string, string>> {
	return Object.fromEntries(
		Object.entries(await c.req.parseBody()).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
}

function requireString(
	body: Record<string, unknown>,
	key: string,
	label: string,
): string {
	const value = body[key];
	if (typeof value !== "string" || value.length === 0) {
		throw new AuthHttpError(400, `${label} is required`, "invalid_request");
	}
	return value;
}

function optionalString(
	body: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = body[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readEmail(body: Record<string, unknown>): string {
	const email = normalizeEmail(requireString(body, "email", "Email"));
	const emailError = validateEmail(email);
	if (emailError) {
		throw new AuthHttpError(400, emailError, "invalid_email");
	}
	return email;
}

/**
 * Require the project's human-verification challenge on a browser request that
 * emails a typed-in address. The token comes as `turnstileToken`, or as the
 * widget's own `cf-turnstile-response` field. The app's server code, calling
 * through its binding, is trusted.
 */
async function assertHumanChallenge(
	c: AuthContext,
	rt: AuthRuntime,
	body: Record<string, unknown>,
): Promise<void> {
	if (!rt.humanChallenge || !isBrowserRequest(c)) {
		return;
	}
	const token =
		optionalString(body, "turnstileToken") ??
		optionalString(body, "cf-turnstile-response");
	if (!token) {
		// An app whose pages do not render the widget yet keeps working.
		if (rt.humanChallenge.enforced && !(await rt.humanChallenge.enforced())) {
			return;
		}
		throw new AuthHttpError(
			400,
			"Complete the verification challenge and try again.",
			"challenge_required",
		);
	}
	const ip = rt.anonymous ? null : rt.clientIp;
	if (!(await rt.humanChallenge.verify(token, ip))) {
		throw new AuthHttpError(
			400,
			"The verification challenge failed. Please try again.",
			"challenge_failed",
		);
	}
}

function readMetadata(
	body: Record<string, unknown>,
	requireName: boolean,
): Record<string, unknown> | null {
	const raw = body.metadata;
	if (raw !== undefined && (typeof raw !== "object" || raw === null)) {
		throw new AuthHttpError(
			400,
			"metadata must be an object",
			"invalid_request",
		);
	}
	const metadata = (raw as Record<string, unknown> | undefined) ?? null;
	if (
		metadata &&
		new TextEncoder().encode(JSON.stringify(metadata)).byteLength >
			AUTH_METADATA_MAX_BYTES
	) {
		throw new AuthHttpError(
			400,
			`metadata must be at most ${AUTH_METADATA_MAX_BYTES} bytes`,
			"invalid_request",
		);
	}
	if (
		requireName &&
		(typeof metadata?.name !== "string" || metadata.name.trim() === "")
	) {
		throw new AuthHttpError(400, "Name is required", "name_required");
	}
	return metadata;
}

async function rateLimit(
	rt: AuthRuntime,
	name: AuthRateLimitName,
	subject: string | null,
): Promise<void> {
	// Per-IP rules key on the client's bucket (IPv6 by /64). Without a known
	// client address they use one shared "unknown" bucket (as auth emails do)
	// instead of being skipped.
	const perIp = name.endsWith("PerIp");
	const bucket = perIp ? clientIpRateLimitKey(subject) : subject;
	if (!bucket && !perIp) {
		return;
	}
	// Addresses and emails only as keyed hashes, so the limiter's store cannot
	// tell who signed in.
	const key = !bucket
		? "unknown"
		: perIp || name === "signinPerEmail"
			? createHmac("sha256", rt.secret).update(bucket).digest("hex")
			: bucket;
	const rule = AUTH_RATE_LIMITS[name];
	const result = await rt.rateLimiter.hit(
		`ploy-auth:${rt.scope}:${name}:${key}`,
		rule.limit,
		rule.windowSeconds,
	);
	if (!result.allowed) {
		throw new AuthHttpError(
			429,
			"Too many requests. Please try again later.",
			"rate_limited",
			{ "Retry-After": String(result.retryAfter) },
		);
	}
}

async function findUserByEmail(
	rt: AuthRuntime,
	email: string,
): Promise<StoredUser | undefined> {
	const rows = await rt.store.query<StoredUser>(
		`SELECT * FROM ${rt.tables.users} WHERE email = ?`,
		[email],
	);
	return rows[0];
}

async function findUserById(
	rt: AuthRuntime,
	userId: string,
): Promise<StoredUser | undefined> {
	const rows = await rt.store.query<StoredUser>(
		`SELECT * FROM ${rt.tables.users} WHERE id = ?`,
		[userId],
	);
	return rows[0];
}

async function insertUser(
	rt: AuthRuntime,
	user: {
		id?: string;
		email: string;
		emailVerified: boolean;
		passwordHash: string;
		metadata: Record<string, unknown> | null;
	},
): Promise<StoredUser> {
	const id = user.id ?? randomUUID();
	const timestamp = now();
	await rt.store.execute(
		`INSERT INTO ${rt.tables.users} (id, email, email_verified, password_hash, created_at, updated_at, metadata)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		[
			id,
			user.email,
			user.emailVerified ? 1 : 0,
			user.passwordHash,
			timestamp,
			timestamp,
			user.metadata ? JSON.stringify(user.metadata) : null,
		],
	);
	return {
		id,
		email: user.email,
		email_verified: user.emailVerified ? 1 : 0,
		password_hash: user.passwordHash,
		created_at: timestamp,
		updated_at: timestamp,
		metadata: user.metadata ? JSON.stringify(user.metadata) : null,
	};
}

/**
 * Passkey relying party ID. With a cookie domain it is that parent domain, so
 * one passkey works on every subdomain that shares the session.
 */
function passkeyRpId(rt: AuthRuntime, origin: string): string {
	const { hostname } = new URL(origin);
	return rt.cookieDomain && isHostWithinDomain(hostname, rt.cookieDomain)
		? rt.cookieDomain
		: hostname;
}

/**
 * A sibling origin under the cookie domain that may call the auth routes with
 * credentials, e.g. app.example.com calling auth.example.com.
 */
function corsOrigin(c: AuthContext, rt: AuthRuntime): string | null {
	const origin = c.req.header("Origin");
	if (!origin || !rt.cookieDomain || !rt.isAllowedAppOrigin(origin)) {
		return null;
	}
	try {
		return isHostWithinDomain(new URL(origin).hostname, rt.cookieDomain)
			? origin
			: null;
	} catch {
		return null;
	}
}

async function startSession(
	c: AuthContext,
	rt: AuthRuntime,
	user: StoredUser,
	checkedHash?: string,
): Promise<void> {
	const { token, sessionId, expiresAt } = createSessionToken(
		user.id,
		user.email,
		rt.secret,
		rt.settings.sessionExpiry,
		rt.cookieDomain,
		sessionLifetime(rt.settings),
	);
	await insertForUser(
		rt,
		user,
		rt.tables.sessions,
		{
			id: sessionId,
			user_id: user.id,
			token_hash: hashToken(token),
			expires_at: expiresAt.toISOString(),
			created_at: now(),
		},
		checkedHash,
	);
	// Only now, so a refused sign-in leaves the browser's cookies alone.
	const previous = verifySessionToken(sessionToken(c, rt) ?? "", rt.secret);
	clearPreviousCookieScope(c, rt, SESSION_COOKIE, previous?.cookieDomain);
	clearSessionFresh(c, rt);
	if (rt.cookieDomain) {
		// A host-only cookie from before the domain was set would shadow this one.
		deleteCookie(c, SESSION_COOKIE, { path: "/" });
	}
	setCookie(c, SESSION_COOKIE, token, {
		...cookieScope(rt),
		httpOnly: true,
		secure: rt.secureCookies,
		sameSite: "Lax",
		maxAge: rt.settings.sessionExpiry,
	});
	markNewSession(c, rt, expiresAt);
}

interface AuthSource {
	method: AuthMethod;
	provider: AuthProviderId | null;
}

const PASSKEY_SOURCE: AuthSource = { method: "passkey", provider: null };

function hookEvent<T extends object>(
	rt: AuthRuntime,
	fields: T,
): AuthHookEventBase & T {
	return {
		id: randomUUID(),
		occurredAt: now(),
		ip: rt.anonymous ? null : rt.clientIp,
		...fields,
	};
}

/** Send an after hook in the background; it never fails the request. */
function notify(
	rt: AuthRuntime,
	name: AuthAfterHookName,
	fields: object,
): void {
	if (rt.hooks) {
		void rt.hooks.after(name, hookEvent(rt, fields));
	}
}

/**
 * Run a before hook. A refusal fails with `refusal.code` and the hook's
 * message; a hook that throws, times out or cannot be reached fails closed.
 */
async function runBeforeHook(
	rt: AuthRuntime,
	name: AuthBeforeHookName,
	fields: object,
	refusal: { code: string; message: string },
): Promise<AuthHookDecision | null> {
	if (!rt.hooks) {
		return null;
	}
	const decision = await rt.hooks
		.before(name, hookEvent(rt, fields))
		.catch((error: unknown) => {
			throw error instanceof AuthHookFailedError
				? new AuthHttpError(
						503,
						"Sign-in is temporarily unavailable. Please try again.",
						"hook_failed",
					)
				: error;
		});
	if (!decision.allow) {
		throw new AuthHttpError(
			403,
			decision.message ?? refusal.message,
			refusal.code,
		);
	}
	return decision;
}

/** Run `beforeSignUp`; resolves to the metadata to create the account with. */
async function approveSignUp(
	rt: AuthRuntime,
	input: AuthSource & {
		email: string;
		metadata: Record<string, unknown> | null;
	},
): Promise<Record<string, unknown> | null> {
	const decision = await runBeforeHook(rt, "beforeSignUp", input, {
		code: "signup_blocked",
		message: "Sign-up is not allowed for this account.",
	});
	return decision?.metadata === undefined ? input.metadata : decision.metadata;
}

/** A project's auth user as the dashboard lists it. */
export interface AdminAuthUser {
	id: string;
	email: string;
	emailVerified: boolean;
	createdAt: string;
	/** An admin vouched for the account, so sign-up screening skips it. */
	screeningExempt: boolean;
	signInMethods: string[];
}

/**
 * A page of a project's auth users, newest first, optionally only those whose
 * email contains `search`.
 */
export async function listAuthUsersForAdmin(
	rt: AuthRuntime,
	input: { search?: string; limit: number; offset: number },
): Promise<{ users: AdminAuthUser[]; hasMore: boolean }> {
	await ensureSchema(rt);
	const { users, identities, passkeys } = rt.tables;
	const search = input.search?.trim().toLowerCase();
	const rows = await rt.store.query<{
		id: string;
		email: string;
		email_verified: number;
		created_at: string;
		screening_exempt: number | null;
		has_password: number;
		providers: string | null;
		has_passkey: number;
	}>(
		`SELECT u.id, u.email, u.email_verified, u.created_at, u.screening_exempt,
		  u.password_hash != '' AS has_password,
		  (SELECT group_concat(provider) FROM (SELECT DISTINCT provider FROM ${identities} WHERE user_id = u.id ORDER BY provider)) AS providers,
		  EXISTS (SELECT 1 FROM ${passkeys} WHERE user_id = u.id) AS has_passkey
		 FROM ${users} u
		 ${search ? "WHERE u.email LIKE ? ESCAPE '\\'" : ""}
		 ORDER BY datetime(u.created_at) DESC, u.created_at DESC, u.id DESC
		 LIMIT ? OFFSET ?`,
		[
			...(search ? [`%${search.replace(/[\\%_]/g, "\\$&")}%`] : []),
			input.limit + 1,
			input.offset,
		],
	);
	return {
		users: rows.slice(0, input.limit).map((row) => ({
			id: row.id,
			email: row.email,
			emailVerified: row.email_verified === 1,
			createdAt: row.created_at,
			screeningExempt: row.screening_exempt === 1,
			signInMethods: [
				...(row.has_password ? ["password"] : []),
				...(row.has_passkey ? ["passkey"] : []),
				...(row.providers ? row.providers.split(",") : []),
			],
		})),
		hasMore: rows.length > input.limit,
	};
}

/**
 * Email an unverified user the project's verification link, under the usual
 * email rate limits, and exempt the account from sign-up screening so the
 * link works from any network. A failed send rejects.
 */
export async function sendVerificationEmailAsAdmin(
	rt: AuthRuntime,
	userId: string,
): Promise<"sent" | "already_verified" | "not_found" | "email_unavailable"> {
	await ensureSchema(rt);
	const user = await findUserById(rt, userId);
	if (!user) {
		return "not_found";
	}
	if (user.email_verified === 1) {
		return "already_verified";
	}
	const message = verificationEmail(rt, user, undefined);
	if (!message || !rt.email) {
		return "email_unavailable";
	}
	await rateLimitEmailRequest(rt, user.email);
	await rt.store.execute(
		`UPDATE ${rt.tables.users} SET screening_exempt = 1, updated_at = ? WHERE id = ?`,
		[now(), user.id],
	);
	await rt.email.send(message);
	return "sent";
}

/**
 * Mark a user's email verified without an email, as following the
 * verification link would, and announce it.
 */
export async function markEmailVerifiedAsAdmin(
	rt: AuthRuntime,
	userId: string,
): Promise<"verified" | "already_verified" | "not_found"> {
	await ensureSchema(rt);
	const user = await findUserById(rt, userId);
	if (!user) {
		return "not_found";
	}
	if (user.email_verified === 1) {
		return "already_verified";
	}
	await rt.store.execute(
		`UPDATE ${rt.tables.users} SET email_verified = 1, screening_exempt = 1, updated_at = ? WHERE id = ?`,
		[now(), user.id],
	);
	const verified = await findUserById(rt, user.id);
	if (verified) {
		notify(rt, "afterEmailVerified", { user: toPublicUser(verified) });
	}
	return "verified";
}

/**
 * Create an account approved by `beforeSignUp` (run here unless the caller
 * already did) and announce it.
 */
async function createUser(
	rt: AuthRuntime,
	input: Parameters<typeof insertUser>[1],
	source: AuthSource,
	approved = false,
): Promise<StoredUser> {
	await assertSignupAllowed(rt, input.email);
	const metadata = approved
		? input.metadata
		: await approveSignUp(rt, {
				email: input.email,
				metadata: input.metadata,
				...source,
			});
	const user = await insertUser(rt, { ...input, metadata });
	const publicUser = toPublicUser(user);
	notify(rt, "afterSignUp", { user: publicUser, ...source });
	if (input.emailVerified) {
		notify(rt, "afterEmailVerified", { user: publicUser });
	}
	return user;
}

/**
 * Start a session after `beforeSignIn` allowed it; a sign-up approved by
 * `beforeSignUp` skips that check. For a password sign-in, `user` must carry the
 * hash the password was checked against, see `insertForUser`.
 */
async function signIn(
	c: AuthContext,
	rt: AuthRuntime,
	user: StoredUser,
	source: AuthSource & { newUser: boolean },
	transport: SessionTransport = "cookie",
): Promise<NativeSessionTokens | null> {
	const publicUser = toPublicUser(user);
	const record = {
		userId: user.id,
		method: source.method,
		provider: source.provider,
	};
	if (!source.newUser) {
		await runBeforeHook(
			rt,
			"beforeSignIn",
			{ user: publicUser, method: source.method, provider: source.provider },
			{
				code: "signin_blocked",
				message: "Sign-in is not allowed for this account.",
			},
		).catch((error: unknown) => {
			if (error instanceof AuthHttpError && error.code === "signin_blocked") {
				recordSignIn(rt, { ...record, result: "refused" });
			}
			throw error;
		});
	}
	const checkedHash =
		source.method === "password" ? (user.password_hash ?? "") : undefined;
	const tokens =
		transport === "token"
			? await issueNativeSession(rt, user, checkedHash)
			: null;
	if (!tokens) {
		await startSession(c, rt, user, checkedHash);
	}
	recordSignIn(rt, { ...record, result: "success" });
	notify(rt, "afterSignIn", { user: publicUser, ...source });
	return tokens;
}

/**
 * `cookie` sets the browser session cookie; `token` returns a native token
 * pair instead, for app servers and mobile clients.
 */
type SessionTransport = "cookie" | "token";

/**
 * The transport a sign-in asked for. Token pairs are handed to server code
 * only: a browser keeps its session in the HttpOnly cookie.
 */
/** A sign-in response; token sessions are never cached by intermediaries. */
function sessionResponse(
	c: AuthContext,
	user: PublicUser,
	session: NativeSessionTokens | null,
): { user: PublicUser; session?: NativeSessionTokens } {
	if (!session) {
		return { user };
	}
	c.header("Cache-Control", "no-store");
	return { user, session };
}

function requestedTransport(
	c: AuthContext,
	body: Record<string, unknown>,
): SessionTransport {
	if (body.transport !== "token") {
		return "cookie";
	}
	// Token pairs go to native apps and server code. A browser page always
	// sends Origin with a POST and keeps its session in the HttpOnly cookie,
	// where scripts cannot read it.
	if (
		c.req.header("Origin") ||
		c.req.header("Sec-Fetch-Site") ||
		c.req.header("Sec-Fetch-Mode")
	) {
		throw new AuthHttpError(
			403,
			"Browsers sign in with the session cookie",
			"cookie_transport_required",
		);
	}
	return "token";
}

/**
 * The end user's IP for rate limits and hooks. Proxied requests carry the
 * platform's own header; server code calling through the binding passes the
 * IP of the request it is serving, which is accepted only from server code.
 */
function withClientIp(
	c: AuthContext,
	rt: AuthRuntime,
	body: Record<string, unknown>,
): AuthRuntime {
	// Canonical like the proxied header, so textual variants of one address
	// share a bucket; per-IP limits then key IPv6 on its /64.
	const ip =
		typeof body.clientIp === "string" && body.clientIp.length <= 64
			? canonicalIp(body.clientIp)
			: null;
	if (isBrowserRequest(c) || !ip) {
		return rt;
	}
	return { ...rt, clientIp: ip };
}

/** What a password sign-in learned about itself before it ended. */
interface SignInTrace extends Pick<SignInAttempt, "email" | "clientIp"> {
	unknownEmail: boolean;
}

const REFUSED_SIGN_IN_CODES = new Set([
	"rate_limited",
	"email_not_verified",
	"signin_blocked",
]);

/** Null for requests that were no sign-in attempt, e.g. a missing password. */
function failedSignInResult(
	error: AuthHttpError,
	attempt: SignInTrace,
): SignInResult | null {
	if (error.code === "invalid_credentials") {
		return attempt.unknownEmail ? "unknown_email" : "wrong_password";
	}
	return REFUSED_SIGN_IN_CODES.has(error.code) ? "refused" : null;
}

/**
 * Report how a password sign-in ended to `rt.onSignInAttempt`. The response
 * passes through untouched, also when reporting fails.
 */
const reportSignIn = createMiddleware<AuthEnv>(async (c, next) => {
	const rt = c.get("authRuntime");
	const attempt: SignInTrace = {
		email: null,
		clientIp: rt.clientIp,
		unknownEmail: false,
	};
	c.set("signInAttempt", attempt);
	await next();
	const error = c.get("authError");
	const result = error
		? failedSignInResult(error, attempt)
		: c.res.ok
			? "success"
			: null;
	if (!result) {
		return;
	}
	try {
		rt.onSignInAttempt?.({
			result,
			email: attempt.email,
			// Without request logs, the address serves the rate limits only.
			clientIp: rt.anonymous ? null : attempt.clientIp,
			seenByEdge: c.req.header("X-Ploy-Auth-Transport") === "browser",
		});
	} catch (reportError) {
		rt.onWarning?.("Sign-in attempt not counted", {
			error:
				reportError instanceof Error
					? reportError.message
					: String(reportError),
		});
	}
});

function sessionToken(c: AuthContext, rt: AuthRuntime): string | undefined {
	const selected = cookieSessionToken(c, rt);
	if (selected) {
		if (getCookie(c, SESSION_COOKIE) !== selected && rt.cookieDomain) {
			deleteCookie(c, SESSION_COOKIE, { path: "/" });
		}
		return selected;
	}
	const header = c.req.header("Authorization");
	return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
}

interface ActiveSession {
	user: StoredUser;
	sessionId: string;
	expiresAt: number;
	nextRefreshAt: number;
}

/** The request's live session, extended when it is due for a refresh. */
async function currentSession(
	c: AuthContext,
	rt: AuthRuntime,
): Promise<ActiveSession | null> {
	const token = sessionToken(c, rt);
	if (!token) {
		return null;
	}
	const payload = verifySessionToken(token, rt.secret);
	if (!payload) {
		return null;
	}
	if (!isCookieDomainTrusted(payload, sessionCookieDomain(rt))) {
		clearPreviousCookieScope(c, rt, SESSION_COOKIE, payload.cookieDomain);
		return null;
	}
	const found = await findLiveSession(rt, token, payload);
	if (!found) {
		return null;
	}
	const { session, user } = found;
	const plan = await refreshSession(c, rt, token, payload, session);
	return {
		user,
		sessionId: session.id,
		expiresAt: plan.expiresAt,
		nextRefreshAt: plan.nextRefreshAt,
	};
}

/** The stored session of a verified token, with its user. Only reads. */
async function findLiveSession(
	rt: AuthRuntime,
	token: string,
	payload: SessionPayload,
): Promise<{ session: StoredSession; user: StoredUser } | null> {
	const [session] = await rt.store.query<StoredSession>(
		`SELECT id, user_id, revoked, expires_at, created_at, transport FROM ${rt.tables.sessions} WHERE token_hash = ?`,
		[hashToken(token)],
	);
	if (
		!session ||
		session.revoked === 1 ||
		session.id !== payload.jti ||
		session.user_id !== payload.sub ||
		!(Date.parse(session.expires_at) > Date.now())
	) {
		return null;
	}
	const user = await findUserOf(rt, "sessions", session.id);
	return user ? { session, user } : null;
}

/**
 * Refuse a sign-in with `keepSession` while the browser has a live session, of
 * any account. The answer depends on that session alone: the submitted address
 * is only compared with the session's own, and never looked up. Unlike
 * `currentUser` this leaves the session cookie alone: the answer can arrive
 * after another tab has signed in.
 */
async function assertNoCookieSession(
	c: AuthContext,
	rt: AuthRuntime,
	email: string | undefined,
): Promise<void> {
	const token = cookieSessionToken(c, rt);
	const payload = token ? verifySessionToken(token, rt.secret) : null;
	if (
		!token ||
		!payload ||
		!isCookieDomainTrusted(payload, sessionCookieDomain(rt))
	) {
		return;
	}
	const current = (await findLiveSession(rt, token, payload))?.user;
	if (current) {
		// Every other POST drops the cached user. Late, that would be the one of a
		// newer session.
		c.header("Set-Cookie", undefined);
		throw new AuthHttpError(
			409,
			email && current.email === normalizeEmail(email)
				? "You are already signed in, probably in another tab. Continue there, or reload this page."
				: `This browser is signed in as ${current.email}. To use another account, sign out there first, then sign in.`,
			"already_signed_in",
		);
	}
}

async function currentUser(
	c: AuthContext,
	rt: AuthRuntime,
): Promise<StoredUser | null> {
	return (await currentSession(c, rt))?.user ?? null;
}

async function requireUser(
	c: AuthContext,
	rt: AuthRuntime,
): Promise<StoredUser> {
	const user = await currentUser(c, rt);
	if (!user) {
		throw new AuthHttpError(401, "Not signed in", "unauthorized");
	}
	return user;
}

function setFlowCookie(c: AuthContext, rt: AuthRuntime, value: object): void {
	const previous = verifyFlow<{ cookieDomain?: string | null }>(
		getCookie(c, FLOW_COOKIE),
		rt.secret,
	);
	clearPreviousCookieScope(c, rt, FLOW_COOKIE, previous?.cookieDomain);
	if (rt.cookieDomain) {
		deleteCookie(c, FLOW_COOKIE, { path: "/" });
	}
	setCookie(
		c,
		FLOW_COOKIE,
		signFlow({ ...value, cookieDomain: rt.cookieDomain ?? null }, rt.secret),
		{
			...cookieScope(rt),
			httpOnly: true,
			secure: rt.secureCookies,
			// Apple returns with a cross-site form POST, which drops Lax cookies.
			sameSite: rt.secureCookies ? "None" : "Lax",
			maxAge: FLOW_TTL_SECONDS,
		},
	);
}

function takeFlow<T extends { kind: string }>(
	c: AuthContext,
	rt: AuthRuntime,
	kind: T["kind"],
): T {
	const flow = verifyFlow<T & { cookieDomain?: string | null }>(
		getCookie(c, FLOW_COOKIE),
		rt.secret,
	);
	clearCookie(c, rt, FLOW_COOKIE);
	clearPreviousCookieScope(c, rt, FLOW_COOKIE, flow?.cookieDomain);
	if (
		flow?.kind !== kind ||
		!isCookieDomainTrusted(flow, sessionCookieDomain(rt))
	) {
		throw new AuthHttpError(
			400,
			"Sign-in request expired. Please try again.",
			"invalid_state",
		);
	}
	return flow;
}

/**
 * Resolve a post-sign-in redirect. Relative paths stay on the app origin;
 * absolute URLs are only honored for allowed app origins, so the endpoint can
 * never be used as an open redirect.
 */
export function resolveRedirect(
	rt: AuthRuntime,
	raw: string | undefined,
): string {
	const fallback = rt.appOrigin ? `${rt.appOrigin}/` : "/";
	if (!raw) {
		return fallback;
	}
	// Browsers drop tabs and newlines from URLs, so "/\t/evil.com" would
	// become the protocol-relative "//evil.com".
	const target = raw.replace(/[\t\n\r]/g, "");
	if (target.startsWith("/")) {
		return /^\/(?:[^/\\]|$)/.test(target)
			? `${rt.appOrigin ?? ""}${target}`
			: fallback;
	}
	try {
		const url = new URL(target);
		return rt.isAllowedAppOrigin(url.origin) ? url.href : fallback;
	} catch {
		return fallback;
	}
}

function withParam(target: string, key: string, value: string): string {
	const [path, hash] = target.split("#", 2);
	const separator = path.includes("?") ? "&" : "?";
	return `${path}${separator}${key}=${encodeURIComponent(value)}${hash === undefined ? "" : `#${hash}`}`;
}

function withError(target: string, code: string): string {
	return withParam(target, ERROR_PARAM, code);
}

function withStatus(target: string, code: string): string {
	return withParam(target, STATUS_PARAM, code);
}

function passwordResetEnabled(rt: AuthRuntime): boolean {
	return rt.settings.passwordEnabled && Boolean(rt.email);
}

function emailVerificationRequired(rt: AuthRuntime): boolean {
	return rt.settings.requireEmailVerification && Boolean(rt.email);
}

function requiresVerification(rt: AuthRuntime, user: StoredUser): boolean {
	return (
		emailVerificationRequired(rt) &&
		Boolean(user.password_hash) &&
		user.email_verified !== 1
	);
}

/**
 * Password accounts must verify their email before a session is issued when
 * the project requires it. Social sign-ins rely on the provider's flag.
 */
function assertEmailVerified(rt: AuthRuntime, user: StoredUser): void {
	if (requiresVerification(rt, user)) {
		throw new AuthHttpError(
			403,
			"Verify your email address before signing in. Check your inbox for the link.",
			"email_not_verified",
		);
	}
}

/**
 * Remember that this browser presented the password of an account that still
 * has to verify its email, so following the link here signs straight in.
 */
function rememberPendingVerification(
	c: AuthContext,
	rt: AuthRuntime,
	user: StoredUser,
): void {
	if (!user.password_hash) {
		return;
	}
	setCookie(
		c,
		PENDING_VERIFICATION_COOKIE,
		createPendingVerificationToken(
			user.id,
			user.password_hash,
			rt.secret,
			rt.cookieDomain ?? null,
		),
		{
			...cookieScope(rt),
			httpOnly: true,
			secure: rt.secureCookies,
			// Sent on the top-level navigation from the email client.
			sameSite: "Lax",
			maxAge: EMAIL_VERIFICATION_TTL_SECONDS,
		},
	);
}

/** The pending verification cookie, if any; valid for `user` when it matches. */
function readPendingVerification(c: AuthContext, rt: AuthRuntime) {
	const raw = getCookie(c, PENDING_VERIFICATION_COOKIE);
	const pending = raw ? verifyPendingVerificationToken(raw, rt.secret) : null;
	return {
		present: Boolean(raw),
		sub: pending?.sub ?? null,
		validFor: (user: StoredUser) =>
			Boolean(
				pending &&
					pending.sub === user.id &&
					pending.matches(user.password_hash ?? "") &&
					isCookieDomainTrusted(pending, sessionCookieDomain(rt)),
			),
		clear: () => {
			clearCookie(c, rt, PENDING_VERIFICATION_COOKIE);
			clearPreviousCookieScope(
				c,
				rt,
				PENDING_VERIFICATION_COOKIE,
				pending?.cookieDomain,
			);
		},
	};
}

/** Consume the pending verification cookie; true when it belongs to `user`. */
function takePendingVerification(
	c: AuthContext,
	rt: AuthRuntime,
	user: StoredUser,
): boolean {
	const pending = readPendingVerification(c, rt);
	if (!pending.present) {
		return false;
	}
	pending.clear();
	return pending.validFor(user);
}

function requireEmailSender(rt: AuthRuntime): void {
	if (!rt.email) {
		throw new AuthHttpError(
			403,
			"Email is not configured for this app",
			"email_unavailable",
		);
	}
}

function magicLinkEnabled(rt: AuthRuntime): boolean {
	return rt.settings.magicLinkEnabled && Boolean(rt.email);
}

function requireMagicLink(rt: AuthRuntime): void {
	if (!rt.settings.magicLinkEnabled) {
		throw new AuthHttpError(
			403,
			"Sign-in links are disabled",
			"magic_link_disabled",
		);
	}
	requireEmailSender(rt);
}

function emailCodeEnabled(rt: AuthRuntime): boolean {
	return rt.settings.emailCodeEnabled && Boolean(rt.email);
}

function requireEmailCode(rt: AuthRuntime): void {
	if (!rt.settings.emailCodeEnabled) {
		throw new AuthHttpError(
			403,
			"Sign-in codes are disabled",
			"email_code_disabled",
		);
	}
	requireEmailSender(rt);
}

function invalidMagicLink(): AuthHttpError {
	return new AuthHttpError(
		400,
		"This sign-in link is invalid or has expired. Request a new one.",
		"invalid_token",
	);
}

function invalidEmailCode(): AuthHttpError {
	return new AuthHttpError(
		400,
		"This code is incorrect or has expired.",
		"invalid_code",
	);
}

/**
 * Hand a message to the project's sender. Failures are logged, never thrown:
 * a failed email must not fail the request or reveal whether an account
 * exists.
 */
async function deliver(
	rt: AuthRuntime,
	message: AuthEmailMessage,
	kind: string,
): Promise<void> {
	if (!rt.email) {
		return;
	}
	try {
		await rt.email.send(message);
	} catch (error) {
		rt.onEmailError?.(error, kind);
	}
}

/** The verification email for a user, or null without an email sender. */
function verificationEmail(
	rt: AuthRuntime,
	user: StoredUser,
	redirect: string | undefined,
): AuthEmailMessage | null {
	if (!rt.email || !rt.authBaseUrl) {
		return null;
	}
	const url = new URL(`${rt.authBaseUrl}/email/verify`);
	url.searchParams.set(
		"token",
		createEmailVerificationToken(user.id, user.email, rt.secret),
	);
	url.searchParams.set("redirect", resolveRedirect(rt, redirect));
	return verifyEmailMessage({
		appName: rt.rpName,
		to: user.email,
		url: url.toString(),
		template: rt.settings.emailTemplates?.verify_email,
	});
}

async function sendVerificationEmail(
	rt: AuthRuntime,
	user: StoredUser,
	redirect: string | undefined,
): Promise<void> {
	const message = verificationEmail(rt, user, redirect);
	if (message) {
		await deliver(rt, message, "verify_email");
	}
}

async function sendPasswordResetEmail(
	rt: AuthRuntime,
	user: StoredUser,
	redirect: string | undefined,
): Promise<void> {
	if (!rt.email || !rt.authBaseUrl || !user.password_hash) {
		return;
	}
	const url = new URL(`${rt.authBaseUrl}/reset-password`);
	url.searchParams.set(
		"token",
		createPasswordResetToken(user.id, user.password_hash, rt.secret),
	);
	url.searchParams.set("redirectTo", resolveRedirect(rt, redirect));
	await deliver(
		rt,
		resetPasswordMessage({
			appName: rt.rpName,
			to: user.email,
			url: url.toString(),
			template: rt.settings.emailTemplates?.reset_password,
		}),
		"reset_password",
	);
}

async function deleteExpiredTokens(rt: AuthRuntime): Promise<void> {
	await rt.store.execute(
		`DELETE FROM ${rt.tables.tokens} WHERE expires_at < ?`,
		[new Date(Date.now() - EXPIRED_TOKEN_RETENTION_MS).toISOString()],
	);
}

/**
 * Email a single-use sign-in link, a sign-in code, or both in one message when
 * both methods are enabled. Only hashes are stored; a link or code without
 * `userId` creates the account (with `metadata`) when it is used. A new code
 * replaces the address's previous one.
 */
async function sendSignInEmail(
	rt: AuthRuntime,
	target: {
		email: string;
		userId: string | null;
		metadata: Record<string, unknown> | null;
	},
	redirect: string | undefined,
	methods: { link: boolean; code: boolean },
): Promise<void> {
	const authBaseUrl = methods.link ? rt.authBaseUrl : null;
	if (!rt.email || (!authBaseUrl && !methods.code)) {
		return;
	}
	const ttlSeconds = methods.code
		? EMAIL_CODE_TTL_SECONDS
		: MAGIC_LINK_TTL_SECONDS;
	const storeToken = (id: string, purpose: string, tokenHash: string) =>
		rt.store.execute(
			`INSERT INTO ${rt.tables.tokens} (id, purpose, token_hash, email, user_id, metadata, expires_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				id,
				purpose,
				tokenHash,
				target.email,
				target.userId,
				target.metadata ? JSON.stringify(target.metadata) : null,
				new Date(Date.now() + ttlSeconds * 1000).toISOString(),
				now(),
			],
		);
	let url: string | null = null;
	if (authBaseUrl) {
		const token = randomId(32);
		await storeToken(randomUUID(), MAGIC_LINK_PURPOSE, hashToken(token));
		const linkUrl = new URL(`${authBaseUrl}/magic-link/verify`);
		linkUrl.searchParams.set("token", token);
		linkUrl.searchParams.set("redirect", resolveRedirect(rt, redirect));
		url = linkUrl.toString();
	}
	const templates = rt.settings.emailTemplates;
	if (!methods.code) {
		if (url) {
			await deliver(
				rt,
				magicLinkMessage({
					appName: rt.rpName,
					to: target.email,
					url,
					newAccount: !target.userId,
					template: templates?.magic_link,
				}),
				"magic_link",
			);
		}
		return;
	}
	await rt.store.execute(
		`DELETE FROM ${rt.tables.tokens} WHERE purpose = ? AND email = ?`,
		[EMAIL_CODE_PURPOSE, target.email],
	);
	const code = createEmailCode();
	const id = randomUUID();
	await storeToken(id, EMAIL_CODE_PURPOSE, hashEmailCode(id, code, rt.secret));
	await deliver(
		rt,
		emailCodeMessage({
			appName: rt.rpName,
			to: target.email,
			code,
			url,
			newAccount: !target.userId,
			template: templates?.email_code,
		}),
		"email_code",
	);
}

/**
 * `POST /magic-link` and `POST /email-code`: both send the same email, with
 * the link, the code or both depending on what the project enables. Sign-ups
 * follow the sign-up rules; unknown addresses get the same response.
 */
async function requestSignInEmail(
	c: AuthContext,
	requestRt: AuthRuntime,
	kind: "magic_link" | "email_code",
): Promise<Response> {
	const body = await readJson(c);
	const rt = withClientIp(c, requestRt, body);
	const email = readEmail(body);
	await assertHumanChallenge(c, rt, body);
	const metadata = readMetadata(body, false);
	const user = await findUserByEmail(rt, email);
	const signup = !user && rt.settings.allowSignups;
	if (signup) {
		// The link or code will create the account, so it needs what sign-up needs.
		readMetadata(body, rt.settings.requireName);
	}
	if (signup) {
		await assertSignupAllowed(rt, email);
	}
	await rateLimitEmailRequest(rt, email);
	await deleteExpiredTokens(rt);
	if (user || signup) {
		// Not awaited, so the response time does not reveal the account.
		void sendSignInEmail(
			rt,
			{
				email,
				userId: user?.id ?? null,
				metadata: user ? null : metadata,
			},
			optionalString(body, "redirect"),
			{ link: magicLinkEnabled(rt), code: emailCodeEnabled(rt) },
		).catch((error: unknown) => {
			rt.onEmailError?.(error, kind);
		});
	}
	return c.json({ success: true });
}

/** A sign-in link token while it is unexpired and unused, without using it. */
async function findMagicLink(
	rt: AuthRuntime,
	token: string | undefined,
): Promise<StoredToken | null> {
	if (!token) {
		return null;
	}
	const rows = await rt.store.query<StoredToken>(
		`SELECT * FROM ${rt.tables.tokens} WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?`,
		[hashToken(token), MAGIC_LINK_PURPOSE, now()],
	);
	return rows[0] ?? null;
}

/**
 * Use up a sign-in link or code by its stored hash. The store reports no row
 * counts, so the claiming UPDATE also replaces the stored hash with a fresh
 * marker and the row is read back by that marker: of two concurrent uses,
 * only one finds it.
 */
async function consumeToken(
	rt: AuthRuntime,
	purpose: string,
	tokenHash: string,
): Promise<StoredToken | null> {
	const marker = `used:${randomId()}`;
	const timestamp = now();
	await rt.store.execute(
		`UPDATE ${rt.tables.tokens} SET used_at = ?, token_hash = ?
		 WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?`,
		[timestamp, marker, tokenHash, purpose, timestamp],
	);
	const rows = await rt.store.query<StoredToken>(
		`SELECT * FROM ${rt.tables.tokens} WHERE token_hash = ?`,
		[marker],
	);
	return rows[0] ?? null;
}

/** Remove the passkeys and linked providers of a user and end their sessions. */
async function dropSignInMethods(
	rt: AuthRuntime,
	userId: string,
): Promise<void> {
	const { identities, passkeys, sessions } = rt.tables;
	await rt.store.execute(
		`UPDATE ${sessions} SET revoked = 1 WHERE user_id = ?`,
		[userId],
	);
	await rt.store.execute(`DELETE FROM ${passkeys} WHERE user_id = ?`, [userId]);
	await rt.store.execute(`DELETE FROM ${identities} WHERE user_id = ?`, [
		userId,
	]);
}

/**
 * Mark an account verified once its owner proved the address (a sign-in link
 * or a provider-verified email). If it was never verified, its password,
 * passkeys, linked providers and sessions are dropped first: whoever
 * registered the address without owning it loses access (pre-account-takeover
 * protection).
 */
async function claimUnverifiedAccount(
	rt: AuthRuntime,
	user: StoredUser,
): Promise<StoredUser> {
	if (user.email_verified === 1) {
		return user;
	}
	// Once before, so an attempt that fails can be repeated, and once after, for
	// what was added in between. Requests that read the account before it was
	// verified add nothing after that: `insertForUser` and `/password/change`.
	await dropSignInMethods(rt, user.id);
	await rt.store.execute(
		`UPDATE ${rt.tables.users} SET password_hash = '', email_verified = 1, updated_at = ? WHERE id = ?`,
		[now(), user.id],
	);
	await dropSignInMethods(rt, user.id);
	const claimed = (await findUserById(rt, user.id)) ?? user;
	notify(rt, "afterEmailVerified", { user: toPublicUser(claimed) });
	return claimed;
}

/**
 * Sign in with a used sign-in link or code: the account it was sent to, or a
 * new one created from it when sign-ups are allowed.
 */
async function signInWithLink(
	c: AuthContext,
	rt: AuthRuntime,
	link: StoredToken,
	method: "magic_link" | "email_code",
	invalid: () => AuthHttpError = invalidMagicLink,
	transport: SessionTransport = "cookie",
): Promise<{ user: StoredUser; session: NativeSessionTokens | null }> {
	const source = { method, provider: null };
	const existing = link.user_id
		? await findUserById(rt, link.user_id)
		: await findUserByEmail(rt, link.email);
	if (link.user_id && existing?.email !== link.email) {
		throw invalid();
	}
	if (!existing) {
		requireSignups(rt);
	}
	const user = existing
		? await claimUnverifiedAccount(rt, existing)
		: await createUser(
				rt,
				{
					email: link.email,
					emailVerified: true,
					passwordHash: "",
					metadata: parseMetadata(link.metadata),
				},
				source,
			);
	const session = await signIn(
		c,
		rt,
		user,
		{ ...source, newUser: !existing },
		transport,
	);
	return { user, session };
}

/**
 * A form post must come from the app or the auth pages, so another site cannot
 * sign a visitor into an account it controls.
 */
function assertFormOrigin(c: AuthContext, rt: AuthRuntime): void {
	const origin = c.req.header("Origin");
	const authOrigin = rt.authBaseUrl ? new URL(rt.authBaseUrl).origin : null;
	if (origin && origin !== authOrigin && !rt.isAllowedAppOrigin(origin)) {
		throw new AuthHttpError(
			403,
			"This request did not come from this app",
			"invalid_origin",
		);
	}
}

/**
 * Replace an outdated hash of `password` unless the stored one changed since it
 * was checked, and return the user's current hash. A concurrent sign-in may
 * have upgraded it first; after a reset or change `password` no longer matches
 * and the sign-in fails like a wrong password.
 */
async function upgradePasswordHash(
	rt: AuthRuntime,
	userId: string,
	password: string,
	checkedHash: string,
): Promise<string> {
	const upgraded = await hashPassword(password);
	await rt.store.execute(
		`UPDATE ${rt.tables.users} SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?`,
		[upgraded, now(), userId, checkedHash],
	);
	const current = (await findUserById(rt, userId))?.password_hash;
	if (
		!current ||
		(current !== upgraded && !(await verifyPassword(password, current)).valid)
	) {
		throw invalidCredentialsError();
	}
	return current;
}

/** The user a reset token belongs to, while it is unexpired and unused. */
async function findResetUser(
	rt: AuthRuntime,
	token: string | undefined,
): Promise<StoredUser | null> {
	const payload = verifyPasswordResetToken(token, rt.secret);
	if (!payload) {
		return null;
	}
	const user = await findUserById(rt, payload.sub);
	return user?.password_hash && payload.matches(user.password_hash)
		? user
		: null;
}

function requestOrigin(c: AuthContext, rt: AuthRuntime): string {
	const origin = c.req.header("Origin");
	if (!origin || !rt.isAllowedAppOrigin(origin)) {
		throw new AuthHttpError(
			400,
			"Passkeys must be used from the application's own origin",
			"invalid_origin",
		);
	}
	return origin;
}

function requirePasskeys(rt: AuthRuntime): void {
	if (!rt.settings.passkeyEnabled) {
		throw new AuthHttpError(403, "Passkeys are disabled", "passkey_disabled");
	}
}

function requirePassword(rt: AuthRuntime): void {
	if (!rt.settings.passwordEnabled) {
		throw new AuthHttpError(
			403,
			"Email and password sign-in is disabled",
			"password_disabled",
		);
	}
}

function requireSignups(rt: AuthRuntime): void {
	if (!rt.settings.allowSignups) {
		throw new AuthHttpError(403, "Sign-ups are disabled", "signups_disabled");
	}
}

/**
 * Refuse a new account the project's sign-up screening rules out: a plus
 * address, a domain the project or the platform blocks, a disposable domain,
 * or a client IP with an abusive reputation. Only account creation is
 * checked, so existing accounts keep signing in with any method.
 */
async function assertSignupAllowed(
	rt: AuthRuntime,
	email: string,
): Promise<void> {
	if (isAllowedSignupEmail(email, rt.settings.allowedSignupEmails)) {
		return;
	}
	const blockDisposableEmails = rt.settings.blockDisposableEmails === true;
	const platformDomains =
		blockDisposableEmails && rt.blockedEmailDomains
			? await rt.blockedEmailDomains()
			: [];
	const restriction = signupEmailRestriction(email, {
		allowPlusAddresses: rt.settings.allowPlusAddresses !== false,
		blockDisposableEmails: true,
		blockedDomains: [
			...(rt.settings.blockedEmailDomains ?? []),
			...platformDomains,
		],
	});
	if (restriction) {
		throw new AuthHttpError(
			400,
			SIGNUP_EMAIL_RESTRICTION_MESSAGES[restriction],
			restriction,
		);
	}
	const domain = emailAddressDomain(email);
	if (
		blockDisposableEmails &&
		domain &&
		rt.isDisposableEmailDomain &&
		(await rt.isDisposableEmailDomain(domain, platformDomains))
	) {
		throw new AuthHttpError(
			400,
			SIGNUP_EMAIL_RESTRICTION_MESSAGES.email_domain_blocked,
			"email_domain_blocked",
		);
	}
	if (await isClientIpBlocked(rt)) {
		throw new AuthHttpError(403, SIGNUP_IP_BLOCKED_MESSAGE, "ip_blocked");
	}
}

/** Whether an admin vouched for the account or allowed its address. */
function isScreeningExempt(rt: AuthRuntime, user: StoredUser): boolean {
	return (
		user.screening_exempt === 1 ||
		isAllowedSignupEmail(user.email, rt.settings.allowedSignupEmails)
	);
}

/** Whether the project refuses the request's client IP as abusive. */
async function isClientIpBlocked(rt: AuthRuntime): Promise<boolean> {
	return Boolean(
		rt.settings.blockAbusiveIps === true &&
			!rt.anonymous &&
			rt.clientIp &&
			rt.isAbusiveIp &&
			(await rt.isAbusiveIp(rt.clientIp)),
	);
}

interface StoredIdentityTokens {
	id: string;
	access_token: string | null;
	refresh_token: string | null;
	token_expires_at: string | null;
	scopes: string | null;
}

/** Access tokens this close to expiry are refreshed before they are handed out. */
const PROVIDER_TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

function tokenBinding(
	identityId: string,
	column: "access_token" | "refresh_token",
) {
	return `${identityId}:${column}`;
}

/**
 * Saves the provider's tokens on an identity. A response without a refresh
 * token keeps the stored one: Google only issues it on first consent.
 */
async function storeProviderTokens(
	rt: AuthRuntime,
	identityId: string,
	tokens: OAuthTokens | null,
	refresh?: { previousAccessToken: string | null; lockId: string },
): Promise<boolean> {
	if (!tokens) {
		return false;
	}
	const accessToken = sealProviderToken(
		rt.secret,
		tokenBinding(identityId, "access_token"),
		tokens.accessToken,
	);
	await rt.store.execute(
		`UPDATE ${rt.tables.identities} SET access_token = ?, refresh_token = COALESCE(?, refresh_token), token_expires_at = ?, scopes = ? WHERE id = ?${refresh ? ` AND access_token IS ? AND EXISTS (SELECT 1 FROM ${rt.tables.tokens} WHERE id = ? AND expires_at > ?)` : ""}`,
		[
			accessToken,
			tokens.refreshToken
				? sealProviderToken(
						rt.secret,
						tokenBinding(identityId, "refresh_token"),
						tokens.refreshToken,
					)
				: null,
			tokens.expiresAt,
			tokens.scopes.join(" "),
			identityId,
			...(refresh ? [refresh.previousAccessToken, refresh.lockId, now()] : []),
		],
	);
	if (!refresh) {
		return true;
	}
	// Production stores do not return rows for mutation statements.
	const rows = await rt.store.query<{ id: string }>(
		`SELECT id FROM ${rt.tables.identities} WHERE id = ? AND access_token = ?`,
		[identityId, accessToken],
	);
	return rows.length > 0;
}

function isUsable(tokens: { expiresAt: string | null }): boolean {
	return (
		!tokens.expiresAt ||
		Date.parse(tokens.expiresAt) - Date.now() > PROVIDER_TOKEN_REFRESH_MARGIN_MS
	);
}

/**
 * The identity's provider tokens, refreshed when the access token is about
 * to expire. Null when the user has to sign in with the provider again.
 */
async function usableProviderTokens(
	rt: AuthRuntime,
	provider: AuthProviderId,
	credentials: OAuthCredentials,
	identity: StoredIdentityTokens,
): Promise<OAuthTokens | null> {
	const deadline = Date.now() + 7000;
	const reload = async () =>
		(
			await rt.store.query<StoredIdentityTokens>(
				`SELECT id, access_token, refresh_token, token_expires_at, scopes FROM ${rt.tables.identities} WHERE id = ?`,
				[identity.id],
			)
		)[0];
	while (identity) {
		const accessToken = openProviderToken(
			rt.secret,
			tokenBinding(identity.id, "access_token"),
			identity.access_token,
		);
		const refreshToken = openProviderToken(
			rt.secret,
			tokenBinding(identity.id, "refresh_token"),
			identity.refresh_token,
		);
		const current = {
			refreshToken,
			expiresAt: identity.token_expires_at,
			scopes: parseAuthScopes(identity.scopes ?? ""),
		};
		if (accessToken && isUsable(current)) {
			return { accessToken, ...current };
		}
		if (!refreshToken) {
			return null;
		}
		if (Date.now() >= deadline) {
			throw new AuthHttpError(
				503,
				"Provider token refresh is busy. Retry shortly.",
				"provider_refresh_busy",
				{ "Retry-After": "1" },
			);
		}
		// A database lease also serializes refreshes handled by other replicas.
		const lockId = randomUUID();
		await rt.store.execute(
			`INSERT INTO ${rt.tables.tokens} (id, purpose, token_hash, email, expires_at)
			 VALUES (?, 'provider_refresh', ?, '', ?)
			 ON CONFLICT(token_hash) DO UPDATE SET id = excluded.id, expires_at = excluded.expires_at
			 WHERE expires_at <= ?`,
			[
				lockId,
				hashToken(`provider-refresh:${identity.id}`),
				new Date(Date.now() + 15000).toISOString(),
				now(),
			],
		);
		const [lock] = await rt.store.query<{ id: string }>(
			`SELECT id FROM ${rt.tables.tokens} WHERE id = ?`,
			[lockId],
		);
		if (!lock) {
			await new Promise<void>((resolve) => setTimeout(resolve, 100));
			identity = await reload();
			continue;
		}
		try {
			const latest = await reload();
			if (!latest || latest.access_token !== identity.access_token) {
				identity = latest;
				continue;
			}
			const refreshed = await OAUTH_PROVIDERS[provider].refresh({
				credentials,
				refreshToken,
				scopes: current.scopes,
				fetch: (input, init) =>
					(rt.fetch ?? fetch)(input, {
						...init,
						signal: AbortSignal.timeout(5000),
					}),
			});
			if (
				await storeProviderTokens(rt, identity.id, refreshed, {
					previousAccessToken: identity.access_token,
					lockId,
				})
			) {
				return refreshed;
			}
			identity = await reload();
		} catch (error) {
			if (!(error instanceof OAuthError)) {
				throw error;
			}
			const latest = await reload();
			if (!latest || latest.access_token === identity.access_token) {
				return null;
			}
			identity = latest;
		} finally {
			await rt.store.execute(
				`DELETE FROM ${rt.tables.tokens} WHERE id = ? AND purpose = 'provider_refresh'`,
				[lockId],
			);
		}
	}
	return null;
}

/** A session may link another sign-in method only this soon after sign-in. */
const LINK_SESSION_MAX_AGE_MS = 10 * 60 * 1000;
const ID_TOKEN_PURPOSE = "id_token";
const APPLE_NOTIFICATION_PURPOSE = "apple_notification";
/** How long a delivered Apple notification is remembered to refuse replays. */
const APPLE_NOTIFICATION_RETENTION_SECONDS = 30 * 24 * 60 * 60;
/** Longest ID token or authorization code accepted. */
const MAX_NATIVE_CREDENTIAL_LENGTH = 16 * 1024;

function requireServerSide(c: AuthContext, what: string): void {
	if (isBrowserRequest(c)) {
		throw new AuthHttpError(
			403,
			`${what} are only available to server-side code`,
			"server_only",
		);
	}
}

/** The user of a live session that signed in within the last few minutes. */
async function freshSessionUser(
	rt: AuthRuntime,
	token: string,
): Promise<StoredUser> {
	const payload = verifySessionToken(token, rt.secret);
	const [session] = payload
		? await rt.store.query<StoredSession>(
				`SELECT id, user_id, revoked, expires_at, created_at FROM ${rt.tables.sessions} WHERE token_hash = ?`,
				[hashToken(token)],
			)
		: [];
	const user =
		payload &&
		session &&
		session.revoked === 0 &&
		session.id === payload.jti &&
		session.user_id === payload.sub &&
		Date.parse(session.expires_at) > Date.now()
			? await findUserOf(rt, "sessions", session.id)
			: undefined;
	if (!session || !user) {
		throw new AuthHttpError(401, "Invalid or expired session", "unauthorized");
	}
	if (Date.now() - Date.parse(session.created_at) > LINK_SESSION_MAX_AGE_MS) {
		throw new AuthHttpError(
			403,
			"Sign in again before linking another account",
			"reauth_required",
		);
	}
	return user;
}

/**
 * Remember a signed provider credential until `expiresAt` (seconds), so it
 * is accepted only once. Returns false when it was already used.
 */
async function consumeOnce(
	rt: AuthRuntime,
	purpose: string,
	credential: string,
	expiresAt: number,
): Promise<boolean> {
	const timestamp = now();
	await rt.store.execute(
		`DELETE FROM ${rt.tables.tokens} WHERE purpose = ? AND expires_at < ?`,
		[purpose, timestamp],
	);
	const id = randomUUID();
	const tokenHash = hashToken(`${purpose}:${credential}`);
	await rt.store.execute(
		`INSERT OR IGNORE INTO ${rt.tables.tokens} (id, purpose, token_hash, email, expires_at, created_at)
		 VALUES (?, ?, ?, '', ?, ?)`,
		[
			id,
			purpose,
			tokenHash,
			new Date(expiresAt * 1000).toISOString(),
			timestamp,
		],
	);
	const [row] = await rt.store.query<{ id: string }>(
		`SELECT id FROM ${rt.tables.tokens} WHERE token_hash = ?`,
		[tokenHash],
	);
	return row?.id === id;
}

/** Forget a credential `consumeOnce` recorded, so a retry is accepted. */
async function forgetOnce(
	rt: AuthRuntime,
	purpose: string,
	credential: string,
): Promise<void> {
	await rt.store.execute(
		`DELETE FROM ${rt.tables.tokens} WHERE token_hash = ?`,
		[hashToken(`${purpose}:${credential}`)],
	);
}

/**
 * Whether an ID token must be fresh and single-use. Apple issues a new token
 * for every authorization, and a nonce makes every token unique. Google's
 * SDKs hand back a cached token for up to its lifetime, so without a nonce
 * a Google token is only checked for expiry, like other providers do.
 */
function strictIdToken(
	provider: IdTokenProvider,
	credentials: OAuthCredentials,
	nonce: string | null,
): boolean {
	return (
		provider === "apple" || nonce !== null || credentials.requireNonce === true
	);
}

function idTokenAudiences(credentials: OAuthCredentials): string[] {
	return [
		...new Set([credentials.clientId, ...(credentials.audiences ?? [])]),
	].filter(Boolean);
}

function idTokenHttpError(error: IdTokenError): AuthHttpError {
	return new AuthHttpError(error.status, error.message, error.code);
}

/**
 * Sign in with an ID token from a provider's native SDK. Only an explicit
 * `linkToken` (a fresh session) links the identity to an existing account;
 * otherwise the identity, or a provider-verified email, decides the account.
 */
async function signInWithIdToken(
	c: AuthContext,
	rt: AuthRuntime,
	provider: IdTokenProvider,
	input: {
		idToken: string;
		nonce: string | null;
		authorizationCode: string | null;
		name: string | null;
		linkToken: string | null;
	},
): Promise<{
	user: StoredUser;
	newUser: boolean;
	session: NativeSessionTokens;
}> {
	const credentials = rt.settings.providers[provider];
	if (!credentials) {
		throw new AuthHttpError(
			404,
			"This sign-in provider is not enabled",
			"provider_disabled",
		);
	}
	const fetchFn = rt.fetch ?? fetch;
	const strict = strictIdToken(provider, credentials, input.nonce);
	let verified;
	try {
		verified = await verifyIdToken({
			provider,
			idToken: input.idToken,
			audiences: idTokenAudiences(credentials),
			authorizedParties: credentials.authorizedParties ?? [],
			nonce: input.nonce,
			requireNonce: credentials.requireNonce ?? false,
			maxAgeSeconds: strict ? undefined : null,
			fetch: fetchFn,
			jwksUrl: rt.jwksUrls?.[provider],
		});
	} catch (error) {
		throw error instanceof IdTokenError ? idTokenHttpError(error) : error;
	}
	await rateLimit(rt, "idTokenPerSubject", `${provider}:${verified.sub}`);
	if (
		strict &&
		!(await consumeOnce(
			rt,
			ID_TOKEN_PURPOSE,
			input.idToken,
			(verified.expiresAt ?? Math.floor(Date.now() / 1000)) + 60,
		))
	) {
		throw new AuthHttpError(
			401,
			"This ID token was already used. Sign in again.",
			"id_token_replayed",
		);
	}

	const linkUser = input.linkToken
		? await freshSessionUser(rt, input.linkToken)
		: null;
	const [identity] = await rt.store.query<{ user_id: string }>(
		`SELECT user_id FROM ${rt.tables.identities} WHERE provider = ? AND provider_user_id = ?`,
		[provider, verified.sub],
	);
	if (linkUser && identity && identity.user_id !== linkUser.id) {
		throw new AuthHttpError(
			409,
			"This account is already linked to another user",
			"identity_in_use",
		);
	}
	// The name is not signed by the provider, so it only names a new account.
	const profile = idTokenProfile(
		provider,
		verified.claims,
		identity ? null : input.name,
	);

	let tokens: OAuthTokens | null = null;
	if (provider === "apple" && input.authorizationCode) {
		try {
			tokens = await exchangeNativeAppleCode({
				credentials,
				clientId: verified.audience,
				code: input.authorizationCode,
				sub: verified.sub,
				fetch: fetchFn,
			});
		} catch (error) {
			rt.onWarning?.("Apple authorization code exchange failed", {
				provider,
				sub: verified.sub,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	let resolved;
	try {
		resolved = await resolveOAuthUser(rt, provider, profile, linkUser, tokens);
	} catch (error) {
		if (error instanceof OAuthError) {
			throw new AuthHttpError(
				error.code === "signups_disabled" ? 403 : 409,
				error.message,
				error.code,
			);
		}
		throw error;
	}
	if (tokens) {
		await rt.store.execute(
			`UPDATE ${rt.tables.identities} SET token_client_id = ? WHERE provider = ? AND provider_user_id = ?`,
			[verified.audience, provider, verified.sub],
		);
	}
	const session = await signIn(
		c,
		rt,
		resolved.user,
		{ method: "oauth", provider, newUser: resolved.newUser },
		"token",
	);
	if (!session) {
		throw new Error("A token session was not issued");
	}
	return { ...resolved, session };
}

interface AppleNotificationEvent {
	type?: unknown;
	sub?: unknown;
	email?: unknown;
	/** Milliseconds since the epoch. */
	event_time?: unknown;
}

function parseAppleEvent(raw: unknown): AppleNotificationEvent | null {
	if (typeof raw === "string") {
		try {
			return parseAppleEvent(JSON.parse(raw) as unknown);
		} catch {
			return null;
		}
	}
	return raw && typeof raw === "object"
		? (raw as AppleNotificationEvent)
		: null;
}

/** Most users one `getSignInMethods` call may ask about. */
const MAX_SIGN_IN_METHOD_USERS = 100;

/**
 * Provider tokens are for the app's server code only. The handler marks every
 * proxied browser request, local dev proxies set X-Forwarded-Host, and
 * browsers always send Fetch Metadata headers.
 */
function isBrowserRequest(c: AuthContext): boolean {
	return (
		c.req.header("X-Ploy-Auth-Transport") === "browser" ||
		Boolean(c.req.header("X-Forwarded-Host")) ||
		Boolean(c.req.header("Sec-Fetch-Site")) ||
		Boolean(c.req.header("Sec-Fetch-Mode")) ||
		Boolean(c.req.header("Origin"))
	);
}

/**
 * Find or create the user for a verified OAuth profile.
 *
 * 1. A known identity (provider + provider user id) signs straight in.
 * 2. A signed-in user gets the identity linked to their account.
 * 3. A provider-verified email matching an existing user links to that user.
 *    If that account's email was never verified, its password, passkeys, linked
 *    providers and sessions are dropped first: whoever registered the address without
 *    owning it loses access (pre-account-takeover protection).
 * 4. Otherwise a new user is created when sign-ups are allowed.
 */
export async function resolveOAuthUser(
	rt: AuthRuntime,
	provider: AuthProviderId,
	profile: OAuthProfile,
	signedInUser: StoredUser | null,
	tokens: OAuthTokens | null = null,
): Promise<{ user: StoredUser; newUser: boolean }> {
	const { identities } = rt.tables;
	const email = profile.email ? normalizeEmail(profile.email) : null;
	const profileJson = JSON.stringify({
		name: profile.name,
		image: profile.image,
	});
	const timestamp = now();

	const existing = await rt.store.query<{ id: string; user_id: string }>(
		`SELECT id, user_id FROM ${identities} WHERE provider = ? AND provider_user_id = ?`,
		[provider, profile.providerUserId],
	);
	if (existing[0]) {
		await rt.store.execute(
			`UPDATE ${identities} SET email = ?, email_verified = ?, profile = ?, updated_at = ? WHERE id = ?`,
			[
				email,
				profile.emailVerified ? 1 : 0,
				profileJson,
				timestamp,
				existing[0].id,
			],
		);
		await storeProviderTokens(rt, existing[0].id, tokens);
		const user = await findUserOf(rt, "identities", existing[0].id);
		if (!user) {
			throw accountChangedError();
		}
		return { user, newUser: false };
	}

	const linkIdentity = async (user: StoredUser) => {
		const identityId = randomUUID();
		await insertForUser(rt, user, identities, {
			id: identityId,
			user_id: user.id,
			provider,
			provider_user_id: profile.providerUserId,
			email,
			email_verified: profile.emailVerified ? 1 : 0,
			profile: profileJson,
			created_at: timestamp,
			updated_at: timestamp,
		});
		await storeProviderTokens(rt, identityId, tokens);
		notify(rt, "afterIdentityLinked", {
			user: toPublicUser(user),
			provider,
			email,
		});
	};

	if (signedInUser) {
		await linkIdentity(signedInUser);
		return { user: signedInUser, newUser: false };
	}

	if (!email) {
		throw new OAuthError(
			"The provider did not share a verified email address",
			"email_required",
		);
	}

	const user = await findUserByEmail(rt, email);
	if (user) {
		if (!profile.emailVerified) {
			throw new OAuthError(
				"An account with this email already exists",
				"account_exists",
			);
		}
		const claimed = await claimUnverifiedAccount(rt, user);
		await linkIdentity(claimed);
		return { user: claimed, newUser: false };
	}

	if (!rt.settings.allowSignups) {
		throw new OAuthError("Sign-ups are disabled", "signups_disabled");
	}
	const metadata: Record<string, unknown> = {};
	if (profile.name) {
		metadata.name = profile.name;
	}
	if (profile.image) {
		metadata.image = profile.image;
	}
	const created = await createUser(
		rt,
		{
			email,
			emailVerified: profile.emailVerifiedForSignUp ?? profile.emailVerified,
			passwordHash: "",
			metadata: Object.keys(metadata).length > 0 ? metadata : null,
		},
		{ method: "oauth", provider },
	);
	await linkIdentity(created);
	return { user: created, newUser: true };
}

/**
 * Refuse to remove a user's last way to sign in. Password sign-in only counts
 * while it is enabled for the project; sign-in links count for everyone while
 * they are available.
 */
async function assertAnotherSignInMethod(
	rt: AuthRuntime,
	user: StoredUser,
	removing: { passkeyId?: string; identityId?: string },
): Promise<void> {
	const [remaining] = await rt.store.query<{
		passkeys: number;
		identities: number;
	}>(
		`SELECT
			(SELECT COUNT(*) FROM ${rt.tables.passkeys} WHERE user_id = ? AND id != ?) AS passkeys,
			(SELECT COUNT(*) FROM ${rt.tables.identities} WHERE user_id = ? AND id != ?) AS identities`,
		[user.id, removing.passkeyId ?? "", user.id, removing.identityId ?? ""],
	);
	const hasPassword =
		Boolean(user.password_hash) && rt.settings.passwordEnabled;
	if (
		!hasPassword &&
		!magicLinkEnabled(rt) &&
		!emailCodeEnabled(rt) &&
		Number(remaining?.passkeys ?? 0) === 0 &&
		Number(remaining?.identities ?? 0) === 0
	) {
		throw new AuthHttpError(
			409,
			"This is your only way to sign in. Add another method before removing it.",
			"last_sign_in_method",
		);
	}
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
	return new Uint8Array(Buffer.from(value, "base64url"));
}

/**
 * Open an email verification link: verifies the address and signs in the
 * browser that signed up. The first open signs in any other browser too, unless
 * `verificationLinkSameBrowser` is on: then the link changes nothing there and
 * returns the address to confirm, and the confirmation (`confirmed`) only
 * verifies it.
 */
async function openVerificationLink(
	c: AuthContext,
	rt: AuthRuntime,
	link: { token: string | undefined; confirmed: boolean },
): Promise<{ error: string | null; confirm?: string }> {
	const sameBrowserOnly = rt.settings.verificationLinkSameBrowser === true;
	await rateLimit(
		rt,
		sameBrowserOnly && !link.confirmed ? "sessionPerIp" : "credentialPerIp",
		rt.clientIp,
	);
	const payload = verifyEmailVerificationToken(link.token, rt.secret);
	const user = payload ? await findUserById(rt, payload.sub) : undefined;
	if (!payload || user?.email !== payload.email) {
		return { error: "invalid_token" };
	}
	const firstUse = user.email_verified !== 1;
	if (
		firstUse &&
		sameBrowserOnly &&
		!link.confirmed &&
		!readPendingVerification(c, rt).validFor(user) &&
		(await currentUser(c, rt))?.id !== user.id
	) {
		return { error: null, confirm: user.email };
	}
	if (
		firstUse &&
		!isScreeningExempt(rt, user) &&
		(await isClientIpBlocked(rt))
	) {
		return { error: "ip_blocked" };
	}
	if (firstUse) {
		await rt.store.execute(
			`UPDATE ${rt.tables.users} SET email_verified = 1, updated_at = ? WHERE id = ? AND email = ?`,
			[now(), user.id, user.email],
		);
		clearSessionCache(c, rt);
		const verified = await findUserById(rt, user.id);
		if (verified) {
			notify(rt, "afterEmailVerified", { user: toPublicUser(verified) });
		}
	}
	// Following the link signs in, so nobody types their password twice: once as
	// a sign-in link, on the open that verifies the address, and otherwise only
	// in the browser that proved the password (sign-up or a refused sign-in), so
	// a forwarded or leaked mail is not a lasting login.
	const verified = (await findUserById(rt, user.id)) ?? user;
	const samePasswordBrowser = takePendingVerification(c, rt, verified);
	const firstOpenSignsIn = firstUse && !sameBrowserOnly && !link.confirmed;
	if (firstOpenSignsIn || samePasswordBrowser) {
		try {
			await signIn(c, rt, verified, {
				method: samePasswordBrowser ? "password" : "magic_link",
				provider: null,
				newUser: false,
			});
		} catch (error) {
			// A refused or unavailable sign-in still leaves the email verified.
			if (!(error instanceof AuthHttpError)) {
				throw error;
			}
		}
	}
	return { error: null };
}

/** Where a verification link leads, with its outcome for the app to show. */
function verificationTarget(target: string, error: string | null): string {
	return error
		? withError(target, error)
		: withStatus(target, "email_verified");
}

/**
 * Ploy Auth HTTP routes. Mounted at `/_ploy/auth` on deployments (through the
 * internal service) and at `/auth` on the local emulator.
 */
export function createAuthRoutes(
	options: CreateAuthRoutesOptions,
): Hono<AuthEnv> {
	const app = new Hono<AuthEnv>();

	app.use("*", async (c, next) => {
		const rt = await options.resolveRuntime(c);
		if (c.req.method !== "OPTIONS") {
			await ensureSchema(rt);
		}
		c.set("authRuntime", rt);
		if (c.req.method !== "GET") {
			clearSessionCache(c, rt);
		}
		await next();
		const allowedOrigin = corsOrigin(c, rt);
		if (allowedOrigin) {
			c.header("Access-Control-Allow-Origin", allowedOrigin);
			c.header("Access-Control-Allow-Credentials", "true");
		}
		if (rt.cookieDomain) {
			c.header("Vary", "Origin", { append: true });
		}
	});

	app.options("*", (c) => {
		if (corsOrigin(c, c.get("authRuntime"))) {
			c.header("Access-Control-Allow-Methods", CORS_METHODS);
			c.header("Access-Control-Allow-Headers", CORS_HEADERS);
			c.header("Access-Control-Max-Age", "600");
		}
		return c.body(null, 204);
	});

	const handle =
		(
			fn: (c: AuthContext, rt: AuthRuntime) => Promise<Response>,
			crossSiteCallback = false,
		) =>
		async (c: AuthContext) => {
			try {
				const rt = c.get("authRuntime");
				if (
					!crossSiteCallback &&
					!["GET", "HEAD", "OPTIONS"].includes(c.req.method)
				) {
					assertFormOrigin(c, rt);
				}
				return await fn(c, rt);
			} catch (error) {
				if (error instanceof AuthHttpError) {
					c.set("authError", error);
					return c.json(errorBody(error), error.status, error.headers);
				}
				throw error;
			}
		};

	app.route("/analytics", createAuthAnalyticsRoutes());

	app.get(
		"/config",
		handle((c, rt) => {
			const providers = (
				Object.keys(rt.settings.providers) as AuthProviderId[]
			).map((id) => ({ id, name: OAUTH_PROVIDERS[id].name }));
			return Promise.resolve(
				c.json({
					password: rt.settings.passwordEnabled,
					passkey: rt.settings.passkeyEnabled,
					allowSignups: rt.settings.allowSignups,
					requireName: rt.settings.requireName,
					emailVerificationRequired: emailVerificationRequired(rt),
					passwordResetEnabled: passwordResetEnabled(rt),
					magicLink: magicLinkEnabled(rt),
					emailCode: emailCodeEnabled(rt),
					providers,
					// Sign-up, verification resends and sign-in emails need a
					// Turnstile token from a widget rendered with this key.
					turnstileSiteKey: rt.humanChallenge?.siteKey ?? null,
				}),
			);
		}),
	);

	for (const mode of ["sign-in", "sign-up"] as const) {
		app.get(
			`/${mode}`,
			handle(async (c, rt) => {
				await rateLimit(rt, "sessionPerIp", rt.clientIp);
				const redirectTo = resolveRedirect(rt, c.req.query("redirectTo"));
				if (await currentUser(c, rt)) {
					return c.redirect(redirectTo, 302);
				}
				const nonce = randomId();
				return c.html(
					renderHostedPage({
						mode,
						settings: rt.settings,
						appName: rt.rpName,
						redirectTo,
						error: c.req.query(ERROR_PARAM) ?? null,
						status: c.req.query(STATUS_PARAM) ?? null,
						passwordResetEnabled: passwordResetEnabled(rt),
						magicLinkEnabled: magicLinkEnabled(rt),
						emailCodeEnabled: emailCodeEnabled(rt),
						turnstileSiteKey: rt.humanChallenge?.siteKey ?? null,
						nonce,
					}),
					200,
					hostedPageHeaders(nonce, {
						turnstile: Boolean(rt.humanChallenge),
					}),
				);
			}),
		);
	}

	app.get(
		"/forgot-password",
		handle(async (c, rt) => {
			await rateLimit(rt, "sessionPerIp", rt.clientIp);
			const nonce = randomId();
			return c.html(
				renderForgotPasswordPage({
					appName: rt.rpName,
					redirectTo: resolveRedirect(rt, c.req.query("redirectTo")),
					available: passwordResetEnabled(rt),
					nonce,
				}),
				200,
				hostedPageHeaders(nonce),
			);
		}),
	);

	app.get(
		"/reset-password",
		handle(async (c, rt) => {
			await rateLimit(rt, "sessionPerIp", rt.clientIp);
			const token = c.req.query("token");
			const valid =
				rt.settings.passwordEnabled && (await findResetUser(rt, token));
			const nonce = randomId();
			return c.html(
				renderResetPasswordPage({
					appName: rt.rpName,
					redirectTo: resolveRedirect(rt, c.req.query("redirectTo")),
					token: valid && token ? token : null,
					nonce,
				}),
				200,
				hostedPageHeaders(nonce),
			);
		}),
	);

	// The pages above send their forms with a script. A browser that has not run
	// it, or does not, posts the form to the page itself: open the page again and
	// read nothing. The address is relative, because the mount path varies.
	for (const page of [
		"sign-in",
		"sign-up",
		"forgot-password",
		"reset-password",
	]) {
		app.post(`/${page}`, (c) => {
			c.header("Cache-Control", "no-store");
			return c.redirect(`${page}${new URL(c.req.url).search}`, 303);
		});
	}

	app.post(
		"/signup",
		handle(async (c, requestRt) => {
			requirePassword(requestRt);
			requireSignups(requestRt);
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			// Public sign-ups always use the cookie, whatever they ask for.
			const transport = isBrowserRequest(c)
				? "cookie"
				: requestedTransport(c, body);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const email = readEmail(body);
			await assertHumanChallenge(c, rt, body);
			await assertSignupAllowed(rt, email);
			const password = requireString(body, "password", "Password");
			const passwordError = validatePasswordStrength(password);
			if (passwordError) {
				throw new AuthHttpError(400, passwordError, "weak_password");
			}
			const metadata = readMetadata(body, rt.settings.requireName);
			if (await findUserByEmail(rt, email)) {
				throw new AuthHttpError(409, "User already exists", "user_exists");
			}
			if (rt.email && rt.authBaseUrl) {
				await rateLimitEmailRequest(rt, email);
			}
			const source = { method: "password", provider: null } as const;
			const user = await createUser(
				rt,
				{
					email,
					emailVerified: false,
					passwordHash: await hashPassword(password),
					metadata,
				},
				source,
			);
			await sendVerificationEmail(rt, user, optionalString(body, "redirect"));
			if (requiresVerification(rt, user)) {
				if (transport === "cookie") {
					rememberPendingVerification(c, rt, user);
				}
				return c.json({
					user: toPublicUser(user),
					emailVerificationRequired: true,
				});
			}
			const session = await signIn(
				c,
				rt,
				user,
				{ ...source, newUser: true },
				transport,
			);
			return c.json(sessionResponse(c, toPublicUser(user), session));
		}),
	);

	app.post(
		"/signin",
		reportSignIn,
		handle(async (c, requestRt) => {
			requirePassword(requestRt);
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			const attempt = c.get("signInAttempt");
			attempt.clientIp = rt.clientIp;
			const transport = requestedTransport(c, body);
			if (transport === "cookie" && body.keepSession === true) {
				// Before anything looks at the address or the password. It reads a
				// session, so it counts as that and not as a sign-in.
				await rateLimit(rt, "sessionPerIp", rt.clientIp);
				await assertNoCookieSession(c, rt, optionalString(body, "email"));
			}
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const email = normalizeEmail(requireString(body, "email", "Email"));
			const password = requireString(body, "password", "Password");
			attempt.email = email;
			await rateLimit(rt, "signinPerEmail", email);
			const user = await findUserByEmail(rt, email);
			if (!user?.password_hash) {
				attempt.unknownEmail = true;
				await verifyDummyPassword(password);
				throw invalidCredentialsError();
			}
			const record = {
				userId: user.id,
				method: "password",
				provider: null,
			} as const;
			const result = await verifyPassword(password, user.password_hash);
			if (!result.valid) {
				recordSignIn(rt, { ...record, result: "failed" });
				throw invalidCredentialsError();
			}
			if (result.needsRehash) {
				// The session and the pending verification cookie below are tied to
				// the stored hash.
				user.password_hash = await upgradePasswordHash(
					rt,
					user.id,
					password,
					user.password_hash,
				);
			}
			if (transport === "cookie" && requiresVerification(rt, user)) {
				rememberPendingVerification(c, rt, user);
			}
			if (requiresVerification(rt, user)) {
				recordSignIn(rt, { ...record, result: "refused" });
			}
			assertEmailVerified(rt, user);
			const session = await signIn(
				c,
				rt,
				user,
				{ method: "password", provider: null, newUser: false },
				transport,
			);
			return c.json(sessionResponse(c, toPublicUser(user), session));
		}),
	);

	app.post(
		"/email/verify/request",
		handle(async (c, rt) => {
			requireEmailSender(rt);
			const body = await readJson(c);
			const email = readEmail(body);
			await assertHumanChallenge(c, rt, body);
			await rateLimitEmailRequest(rt, email);
			const user = await findUserByEmail(rt, email);
			if (user && user.email_verified !== 1) {
				// Not awaited, so the response time does not reveal the account.
				void sendVerificationEmail(rt, user, optionalString(body, "redirect"));
			}
			return c.json({ success: true });
		}),
	);

	app.get(
		"/email/verify",
		handle(async (c, rt) => {
			const token = c.req.query("token");
			const { error, confirm } = await openVerificationLink(c, rt, {
				token,
				confirmed: false,
			});
			const target = resolveRedirect(rt, c.req.query("redirect"));
			if (!confirm || !token) {
				return c.redirect(verificationTarget(target, error), 302);
			}
			const nonce = randomId();
			return c.html(
				renderVerifyEmailPage({
					appName: rt.rpName,
					redirectTo: target,
					token,
					email: confirm,
					nonce,
				}),
				200,
				hostedPageHeaders(nonce, { secretUrl: true }),
			);
		}),
	);

	// The button of that page. Browsers apply the page's `form-action 'self'` to
	// redirects of the form too, so the answer is a page that moves on by itself:
	// the app may be on another origin than these pages.
	app.post(
		"/email/verify",
		handle(async (c, rt) => {
			const form = await readForm(c);
			let error: string | null;
			let refused: AuthHttpError | null = null;
			try {
				({ error } = await openVerificationLink(c, rt, {
					token: form.token,
					confirmed: true,
				}));
			} catch (cause) {
				if (!(cause instanceof AuthHttpError)) {
					throw cause;
				}
				refused = cause;
				error = cause.code;
			}
			const nonce = randomId();
			return c.html(
				renderVerifiedPage({
					appName: rt.rpName,
					redirectTo: verificationTarget(
						resolveRedirect(rt, form.redirect),
						error,
					),
					error,
					nonce,
				}),
				refused?.status ?? 200,
				{ ...hostedPageHeaders(nonce), ...refused?.headers },
			);
		}),
	);

	// The browser that signed up polls this while it waits, so it continues
	// signed in once the address is verified, even from another device.
	app.post(
		"/email/verify/continue",
		handle(async (c, rt) => {
			await rateLimit(rt, "sessionPerIp", rt.clientIp);
			const pending = readPendingVerification(c, rt);
			const user = pending.sub
				? await findUserById(rt, pending.sub)
				: undefined;
			if (!user || !pending.validFor(user)) {
				if (pending.present) {
					pending.clear();
				}
				throw new AuthHttpError(
					401,
					"Sign in to continue.",
					"no_pending_verification",
				);
			}
			assertEmailVerified(rt, user);
			pending.clear();
			await signIn(c, rt, user, {
				method: "password",
				provider: null,
				newUser: false,
			});
			return c.json({ user: toPublicUser(user) });
		}),
	);

	app.post(
		"/password/forgot",
		handle(async (c, requestRt) => {
			requirePassword(requestRt);
			requireEmailSender(requestRt);
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			const email = readEmail(body);
			await rateLimitEmailRequest(rt, email);
			const user = await findUserByEmail(rt, email);
			if (user?.password_hash) {
				// Not awaited, so the response time does not reveal the account.
				void sendPasswordResetEmail(rt, user, optionalString(body, "redirect"));
			}
			return c.json({ success: true });
		}),
	);

	app.post(
		"/password/reset",
		handle(async (c, requestRt) => {
			requirePassword(requestRt);
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const token = requireString(body, "token", "Token");
			const password = requireString(body, "password", "Password");
			const invalid = new AuthHttpError(
				400,
				"This reset link is invalid or has expired. Request a new one.",
				"invalid_token",
			);
			const user = await findResetUser(rt, token);
			if (!user?.password_hash) {
				throw invalid;
			}
			const passwordError = validatePasswordStrength(password);
			if (passwordError) {
				throw new AuthHttpError(400, passwordError, "weak_password");
			}
			const passwordHash = await hashPassword(password);
			if (user.email_verified !== 1) {
				await dropSignInMethods(rt, user.id);
			}
			// Following the link proves the user owns the address.
			await rt.store.execute(
				`UPDATE ${rt.tables.users} SET password_hash = ?, email_verified = 1, updated_at = ? WHERE id = ? AND password_hash = ?`,
				[passwordHash, now(), user.id, user.password_hash],
			);
			const updated = await findUserById(rt, user.id);
			if (updated?.password_hash !== passwordHash) {
				throw invalid;
			}
			if (user.email_verified === 1) {
				await rt.store.execute(
					`UPDATE ${rt.tables.sessions} SET revoked = 1 WHERE user_id = ?`,
					[user.id],
				);
			} else {
				await dropSignInMethods(rt, user.id);
			}
			await deliver(
				rt,
				passwordChangedMessage({
					appName: rt.rpName,
					to: user.email,
					template: rt.settings.emailTemplates?.password_changed,
				}),
				"password_changed",
			);
			const publicUser = toPublicUser(updated);
			notify(rt, "afterPasswordReset", { user: publicUser });
			if (user.email_verified !== 1) {
				notify(rt, "afterEmailVerified", { user: publicUser });
			}
			return c.json({ success: true });
		}),
	);

	app.post(
		"/password/change",
		handle(async (c, rt) => {
			requirePassword(rt);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const user = await requireUser(c, rt);
			await rateLimit(rt, "signinPerEmail", user.email);
			const body = await readJson(c);
			const newPassword = requireString(body, "newPassword", "New password");
			const currentHash = user.password_hash ?? "";
			if (currentHash) {
				const current = requireString(
					body,
					"currentPassword",
					"Current password",
				);
				if (!(await verifyPassword(current, currentHash)).valid) {
					throw new AuthHttpError(
						401,
						"Current password is incorrect",
						"invalid_credentials",
					);
				}
			}
			const passwordError = validatePasswordStrength(newPassword);
			if (passwordError) {
				throw new AuthHttpError(400, passwordError, "weak_password");
			}
			const passwordHash = await hashPassword(newPassword);
			await rt.store.execute(
				`UPDATE ${rt.tables.users} SET password_hash = ?, updated_at = ? WHERE id = ? AND COALESCE(password_hash, '') = ? AND email_verified = ?`,
				[passwordHash, now(), user.id, currentHash, user.email_verified],
			);
			const updated = await findUserById(rt, user.id);
			if (!updated || updated.password_hash !== passwordHash) {
				throw new AuthHttpError(
					409,
					"Your password was changed in the meantime. Please try again.",
					"conflict",
				);
			}
			await rt.store.execute(
				`UPDATE ${rt.tables.sessions} SET revoked = 1 WHERE user_id = ? AND token_hash != ?`,
				[user.id, hashToken(sessionToken(c, rt) ?? "")],
			);
			await deliver(
				rt,
				passwordChangedMessage({
					appName: rt.rpName,
					to: user.email,
					kind: currentHash ? "changed" : "set",
					template: rt.settings.emailTemplates?.password_changed,
				}),
				"password_changed",
			);
			notify(rt, "afterPasswordChange", {
				user: toPublicUser(updated),
				kind: currentHash ? "changed" : "set",
			});
			return c.json({ user: toPublicUser(updated) });
		}),
	);

	app.post(
		"/magic-link",
		handle(async (c, rt) => {
			requireMagicLink(rt);
			return await requestSignInEmail(c, rt, "magic_link");
		}),
	);

	app.post(
		"/email-code",
		handle(async (c, rt) => {
			requireEmailCode(rt);
			return await requestSignInEmail(c, rt, "email_code");
		}),
	);

	app.post(
		"/email-code/verify",
		handle(async (c, requestRt) => {
			requireEmailCode(requestRt);
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			const transport = requestedTransport(c, body);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const email = normalizeEmail(requireString(body, "email", "Email"));
			const code = requireString(body, "code", "Code").replace(/[\s-]/g, "");
			if (!new RegExp(`^\\d{${EMAIL_CODE_LENGTH}}$`).test(code)) {
				throw invalidEmailCode();
			}
			const [row] = await rt.store.query<StoredToken>(
				`SELECT * FROM ${rt.tables.tokens} WHERE purpose = ? AND email = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
				[EMAIL_CODE_PURPOSE, email, now()],
			);
			if (!row) {
				throw invalidEmailCode();
			}
			// Every guess counts before the comparison, so concurrent guesses
			// cannot get past the limit.
			const attempt = await rt.rateLimiter.hit(
				`ploy-auth:${rt.scope}:emailCodeAttempt:${row.id}`,
				EMAIL_CODE_MAX_ATTEMPTS,
				EMAIL_CODE_TTL_SECONDS,
			);
			if (!attempt.allowed) {
				await rt.store.execute(`DELETE FROM ${rt.tables.tokens} WHERE id = ?`, [
					row.id,
				]);
				throw new AuthHttpError(
					400,
					"Too many incorrect codes. Request a new one.",
					"too_many_attempts",
				);
			}
			if (!emailCodeMatches(row.token_hash, row.id, code, rt.secret)) {
				if (row.user_id) {
					recordSignIn(rt, {
						userId: row.user_id,
						method: "email_code",
						provider: null,
						result: "failed",
					});
				}
				throw invalidEmailCode();
			}
			const claimed = await consumeToken(
				rt,
				EMAIL_CODE_PURPOSE,
				row.token_hash,
			);
			if (!claimed) {
				throw invalidEmailCode();
			}
			const { user, session } = await signInWithLink(
				c,
				rt,
				claimed,
				"email_code",
				invalidEmailCode,
				transport,
			);
			return c.json(sessionResponse(c, toPublicUser(user), session));
		}),
	);

	app.get(
		"/magic-link/verify",
		handle(async (c, rt) => {
			await rateLimit(rt, "sessionPerIp", rt.clientIp);
			const token = c.req.query("token");
			// Only looks the token up: mail scanners open links before the user does.
			const link = magicLinkEnabled(rt) ? await findMagicLink(rt, token) : null;
			const nonce = randomId();
			return c.html(
				renderMagicLinkPage({
					appName: rt.rpName,
					redirectTo: resolveRedirect(rt, c.req.query("redirect")),
					token: link && token ? token : null,
					email: link?.email ?? null,
					nonce,
				}),
				200,
				hostedPageHeaders(nonce),
			);
		}),
	);

	app.post(
		"/magic-link/verify",
		handle(async (c, rt) => {
			const form = isFormPost(c);
			const body = form ? await readForm(c) : await readJson(c);
			const target = resolveRedirect(rt, optionalString(body, "redirect"));
			try {
				requireMagicLink(rt);
				await rateLimit(rt, "credentialPerIp", rt.clientIp);
				if (form) {
					assertFormOrigin(c, rt);
				}
				const token = optionalString(body, "token");
				const link = token
					? await consumeToken(rt, MAGIC_LINK_PURPOSE, hashToken(token))
					: null;
				if (!link) {
					throw invalidMagicLink();
				}
				const { user } = await signInWithLink(c, rt, link, "magic_link");
				return form
					? c.redirect(target, 302)
					: c.json({ user: toPublicUser(user) });
			} catch (error) {
				if (form && error instanceof AuthHttpError) {
					return c.redirect(withError(target, error.code), 302);
				}
				throw error;
			}
		}),
	);

	app.post(
		"/signout",
		handle(async (c, rt) => {
			const browser = isBrowserRequest(c);
			if (browser) {
				await rateLimit(rt, "sessionPerIp", rt.clientIp);
			}
			const token = sessionToken(c, rt);
			const payload = token ? verifySessionToken(token, rt.secret) : null;
			if (!browser && payload) {
				await rateLimit(rt, "signOutPerSession", payload.jti);
			}
			if (token && payload) {
				// The remote store discards mutation rows; claim revocation before selecting.
				// The marker is the same when the write is repeated, so a first one that
				// was applied without an answer still counts, once.
				const marker = `revoked:${randomUUID()}`;
				await endSession(
					rt,
					`UPDATE ${rt.tables.sessions} SET revoked = 1, token_hash = ? WHERE token_hash = ? AND revoked = 0 AND expires_at > ?`,
					[marker, hashToken(token), now()],
				);
				const revoked = await rt.store.query<{ user_id: string }>(
					`SELECT user_id FROM ${rt.tables.sessions} WHERE token_hash = ? AND revoked = 1`,
					[marker],
				);
				if (revoked[0]) {
					notify(rt, "afterSignOut", { userId: revoked[0].user_id });
				}
			}
			clearCookie(c, rt, SESSION_COOKIE);
			clearPreviousCookieScope(
				c,
				rt,
				SESSION_COOKIE,
				token ? verifySessionToken(token, rt.secret)?.cookieDomain : null,
			);
			clearSessionFresh(c, rt);
			return c.json({ success: true });
		}),
	);

	app.get(
		"/me",
		handle(async (c, rt) => {
			const browser = isBrowserRequest(c);
			if (browser) {
				await rateLimit(rt, "sessionPerIp", rt.clientIp);
			}
			const token = sessionToken(c, rt);
			if (!token) {
				throw new AuthHttpError(401, "Missing authentication", "unauthorized");
			}
			if (!browser) {
				// The binding sends no client address, so its calls are counted per
				// session. A token that does not verify is not counted; it is refused
				// below before any query.
				const payload = verifySessionToken(token, rt.secret);
				if (payload) {
					await rateLimit(rt, "checkPerSession", payload.jti);
				}
			}
			const cached = readSessionCache(c, rt, token);
			if (cached) {
				return c.json({ user: cached });
			}
			const session = await currentSession(c, rt);
			if (!session) {
				if (cookieSessionToken(c, rt) === token) {
					clearCookie(c, rt, SESSION_COOKIE);
					clearSessionCache(c, rt);
					clearSessionFresh(c, rt);
				}
				throw new AuthHttpError(
					401,
					"Invalid or expired session",
					"unauthorized",
				);
			}
			const user = toPublicUser(session.user);
			writeSessionCache(c, rt, token, { ...session, user });
			return c.json({ user });
		}),
	);

	app.get(
		"/oauth/:provider",
		handle(async (c, rt) => {
			const providerId = c.req.param("provider") ?? "";
			const credentials = isAuthProviderId(providerId)
				? rt.settings.providers[providerId]
				: undefined;
			if (!isAuthProviderId(providerId) || !credentials) {
				throw new AuthHttpError(
					404,
					"This sign-in provider is not enabled",
					"provider_disabled",
				);
			}
			if (!rt.authBaseUrl) {
				throw new AuthHttpError(
					400,
					"Social sign-in needs a public origin",
					"invalid_origin",
				);
			}
			await rateLimit(rt, "challengePerIp", rt.clientIp);
			const flow: OAuthFlow = {
				kind: "oauth",
				provider: providerId,
				state: randomId(),
				codeVerifier: randomId(32),
				redirectTo: resolveRedirect(rt, c.req.query("redirectTo")),
			};
			setFlowCookie(c, rt, flow);
			const url = OAUTH_PROVIDERS[providerId].authorizationUrl({
				credentials,
				redirectUri: `${rt.authBaseUrl}/callback/${providerId}`,
				state: flow.state,
				codeVerifier: flow.codeVerifier,
			});
			return c.redirect(url.toString(), 302);
		}),
	);

	const callback = handle(async (c, rt) => {
		const providerId = c.req.param("provider") ?? "";
		const params = c.req.method === "POST" ? await readForm(c) : c.req.query();
		const flow = verifyFlow<OAuthFlow & { cookieDomain?: string | null }>(
			getCookie(c, FLOW_COOKIE),
			rt.secret,
		);
		clearCookie(c, rt, FLOW_COOKIE);
		clearPreviousCookieScope(c, rt, FLOW_COOKIE, flow?.cookieDomain);
		const fallback = resolveRedirect(rt, undefined);
		if (
			flow?.kind !== "oauth" ||
			!isCookieDomainTrusted(flow, sessionCookieDomain(rt)) ||
			flow.provider !== providerId ||
			!params.state ||
			params.state !== flow.state
		) {
			return c.redirect(withError(fallback, "invalid_state"), 302);
		}
		const redirectTo = flow.redirectTo;
		if (params.error) {
			return c.redirect(withError(redirectTo, "access_denied"), 302);
		}
		const credentials = rt.settings.providers[flow.provider];
		if (!credentials || !rt.authBaseUrl || !params.code) {
			return c.redirect(withError(redirectTo, "provider_disabled"), 302);
		}
		try {
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const { profile, tokens } = await OAUTH_PROVIDERS[flow.provider].exchange(
				{
					credentials,
					redirectUri: `${rt.authBaseUrl}/callback/${flow.provider}`,
					code: params.code,
					codeVerifier: flow.codeVerifier,
					user: params.user,
					fetch: rt.fetch ?? fetch,
				},
			);
			const signedIn = await currentUser(c, rt);
			const { user, newUser } = await resolveOAuthUser(
				rt,
				flow.provider,
				profile,
				signedIn,
				tokens,
			);
			await signIn(c, rt, user, {
				method: "oauth",
				provider: flow.provider,
				newUser,
			});
			return c.redirect(redirectTo, 302);
		} catch (error) {
			if (error instanceof OAuthError) {
				return c.redirect(withError(redirectTo, error.code), 302);
			}
			if (error instanceof AuthHttpError) {
				return c.redirect(withError(redirectTo, error.code), 302);
			}
			throw error;
		}
	}, true);
	app.get("/callback/:provider", callback);
	app.post("/callback/:provider", callback);

	app.get(
		"/provider-token/:provider",
		handle(async (c, rt) => {
			c.header("Cache-Control", "no-store");
			if (isBrowserRequest(c)) {
				throw new AuthHttpError(
					403,
					"Provider tokens are only available to server-side code",
					"server_only",
				);
			}
			const user = await requireUser(c, rt);
			const providerId = c.req.param("provider") ?? "";
			const credentials = isAuthProviderId(providerId)
				? rt.settings.providers[providerId]
				: undefined;
			if (!isAuthProviderId(providerId) || !credentials) {
				throw new AuthHttpError(
					404,
					"This sign-in provider is not enabled",
					"provider_disabled",
				);
			}
			const [identity] = await rt.store.query<StoredIdentityTokens>(
				`SELECT id, access_token, refresh_token, token_expires_at, scopes FROM ${rt.tables.identities}
				 WHERE user_id = ? AND provider = ? AND access_token IS NOT NULL
				 ORDER BY updated_at DESC LIMIT 1`,
				[user.id, providerId],
			);
			if (!identity) {
				throw new AuthHttpError(
					404,
					"No provider token is stored for this user",
					"provider_not_linked",
				);
			}
			const tokens = await usableProviderTokens(
				rt,
				providerId,
				credentials,
				identity,
			);
			if (!tokens) {
				throw new AuthHttpError(
					409,
					"The provider token expired. Sign in with the provider again.",
					"provider_reauth_required",
				);
			}
			const configured = supportsCustomAuthScopes(providerId)
				? (credentials.scopes ?? [])
				: [];
			return c.json({
				provider: providerId,
				accessToken: tokens.accessToken,
				expiresAt: tokens.expiresAt,
				scopes: tokens.scopes,
				missingScopes: configured.filter(
					(scope) => !tokens.scopes.includes(scope),
				),
			});
		}),
	);

	app.post(
		"/oauth/:provider/id-token",
		handle(async (c, requestRt) => {
			c.header("Cache-Control", "no-store");
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const providerId = c.req.param("provider") ?? "";
			if (!isIdTokenProvider(providerId)) {
				throw new AuthHttpError(
					404,
					"This provider does not support native sign-in",
					"provider_disabled",
				);
			}
			const idToken = requireString(body, "idToken", "ID token");
			const authorizationCode = optionalString(body, "authorizationCode");
			const nonce = optionalString(body, "nonce");
			if (
				idToken.length > MAX_NATIVE_CREDENTIAL_LENGTH ||
				(authorizationCode?.length ?? 0) > MAX_NATIVE_CREDENTIAL_LENGTH ||
				(nonce?.length ?? 0) > 1024
			) {
				throw new AuthHttpError(400, "Request is too large", "invalid_request");
			}
			const link = body.link;
			const linkToken =
				link && typeof link === "object" && !Array.isArray(link)
					? optionalString(link as Record<string, unknown>, "sessionToken")
					: undefined;
			if (link !== undefined && link !== null && !linkToken) {
				throw new AuthHttpError(
					400,
					"link.sessionToken is required",
					"invalid_request",
				);
			}
			const { user, newUser, session } = await signInWithIdToken(
				c,
				rt,
				providerId,
				{
					idToken,
					nonce: nonce ?? null,
					authorizationCode: authorizationCode ?? null,
					name: sanitizeClientName(body.name),
					linkToken: linkToken ?? null,
				},
			);
			return c.json({ user: toPublicUser(user), newUser, session });
		}),
	);

	app.post(
		"/token",
		handle(async (c, requestRt) => {
			c.header("Cache-Control", "no-store");
			const body = isFormPost(c) ? await readForm(c) : await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			await rateLimit(rt, "tokenPerIp", rt.clientIp);
			const grantType = body.grant_type ?? body.grantType ?? "refresh_token";
			if (grantType !== "refresh_token") {
				throw new AuthHttpError(
					400,
					"grant_type must be refresh_token",
					"unsupported_grant_type",
				);
			}
			const refreshToken =
				optionalString(body, "refresh_token") ??
				optionalString(body, "refreshToken");
			if (!refreshToken) {
				throw new AuthHttpError(
					400,
					"Refresh token is required",
					"invalid_request",
				);
			}
			try {
				const { tokens } = await rotateRefreshToken(rt, refreshToken);
				return c.json({ session: tokens });
			} catch (error) {
				if (error instanceof NativeSessionError) {
					throw new AuthHttpError(401, error.message, error.code);
				}
				throw error;
			}
		}),
	);

	app.post(
		"/token/revoke",
		handle(async (c, requestRt) => {
			c.header("Cache-Control", "no-store");
			const body = isFormPost(c) ? await readForm(c) : await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			const perSession = !isBrowserRequest(c) && !rt.clientIp;
			if (!perSession) {
				await rateLimit(rt, "tokenPerIp", rt.clientIp);
			}
			const token = optionalString(body, "token");
			if (!token) {
				throw new AuthHttpError(400, "Token is required", "invalid_request");
			}
			const session = await findNativeSession(rt, token);
			if (session && perSession) {
				await rateLimit(rt, "signOutPerSession", session.id);
			}
			if (session && !session.revoked) {
				await revokeSessionById(rt, session.id);
				notify(rt, "afterSignOut", { userId: session.userId });
			}
			// Like RFC 7009, an unknown token is not an error.
			return c.json({ success: true });
		}),
	);

	app.post(
		"/sessions",
		handle(async (c, requestRt) => {
			c.header("Cache-Control", "no-store");
			// Mints a session for any user of the project: server code only.
			requireServerSide(c, "Token sessions");
			const body = await readJson(c);
			const rt = withClientIp(c, requestRt, body);
			const user = await findUserById(
				rt,
				requireString(body, "userId", "User ID"),
			);
			if (!user) {
				throw new AuthHttpError(404, "User not found", "user_not_found");
			}
			const session = await signIn(
				c,
				rt,
				user,
				{ method: "server", provider: null, newUser: false },
				"token",
			);
			return c.json({ user: toPublicUser(user), session });
		}),
	);

	app.post(
		"/users/delete",
		handle(async (c, rt) => {
			c.header("Cache-Control", "no-store");
			requireServerSide(c, "User deletion");
			const body = await readJson(c);
			const user = await findUserById(
				rt,
				requireString(body, "userId", "User ID"),
			);
			if (!user) {
				throw new AuthHttpError(404, "User not found", "user_not_found");
			}
			const revokedProviders: AuthProviderId[] = [];
			if (body.revokeProviderTokens === true) {
				const identities = await rt.store.query<
					StoredIdentityTokens & {
						provider: string;
						token_client_id: string | null;
					}
				>(
					`SELECT id, provider, access_token, refresh_token, token_expires_at, scopes, token_client_id FROM ${rt.tables.identities} WHERE user_id = ?`,
					[user.id],
				);
				for (const identity of identities) {
					const provider = identity.provider;
					const credentials = isAuthProviderId(provider)
						? rt.settings.providers[provider]
						: undefined;
					if (!isAuthProviderId(provider) || !credentials) {
						continue;
					}
					const refreshToken = openProviderToken(
						rt.secret,
						tokenBinding(identity.id, "refresh_token"),
						identity.refresh_token,
					);
					const accessToken = openProviderToken(
						rt.secret,
						tokenBinding(identity.id, "access_token"),
						identity.access_token,
					);
					const token = refreshToken ?? accessToken;
					if (!token) {
						continue;
					}
					try {
						await revokeProviderToken({
							provider,
							credentials,
							clientId: identity.token_client_id ?? credentials.clientId,
							token,
							tokenType: refreshToken ? "refresh_token" : "access_token",
							fetch: rt.fetch ?? fetch,
						});
						revokedProviders.push(provider);
					} catch (error) {
						rt.onWarning?.("Provider token revocation failed", {
							provider,
							userId: user.id,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			}
			const { users, sessions, identities, passkeys, tokens, refreshTokens } =
				rt.tables;
			await rt.store.execute(
				`DELETE FROM ${refreshTokens} WHERE session_id IN (SELECT id FROM ${sessions} WHERE user_id = ?)`,
				[user.id],
			);
			for (const table of [sessions, identities, passkeys, tokens]) {
				await rt.store.execute(`DELETE FROM ${table} WHERE user_id = ?`, [
					user.id,
				]);
			}
			await deleteUserSignInRecords(rt.store, user.id);
			await rt.store.execute(`DELETE FROM ${users} WHERE id = ?`, [user.id]);
			return c.json({ success: true, revokedProviders });
		}),
	);

	app.post(
		"/apple/notifications",
		handle(async (c, rt) => {
			await rateLimit(rt, "notificationPerIp", rt.clientIp);
			const credentials = rt.settings.providers.apple;
			if (!credentials) {
				throw new AuthHttpError(
					404,
					"This sign-in provider is not enabled",
					"provider_disabled",
				);
			}
			const payload = requireString(await readJson(c), "payload", "Payload");
			if (payload.length > MAX_NATIVE_CREDENTIAL_LENGTH) {
				throw new AuthHttpError(400, "Request is too large", "invalid_request");
			}
			let verified;
			try {
				verified = await verifyIdToken({
					provider: "apple",
					idToken: payload,
					audiences: idTokenAudiences(credentials),
					// Apple retries deliveries, so old notifications stay valid.
					maxAgeSeconds: null,
					requireExpiry: false,
					requireSubject: false,
					fetch: rt.fetch ?? fetch,
					jwksUrl: rt.jwksUrls?.apple,
				});
			} catch (error) {
				throw error instanceof IdTokenError ? idTokenHttpError(error) : error;
			}
			const event = parseAppleEvent(verified.claims.events);
			if (
				!event ||
				typeof event.type !== "string" ||
				typeof event.sub !== "string"
			) {
				throw new AuthHttpError(400, "Unknown event", "invalid_request");
			}
			const sub = event.sub;
			await rateLimit(rt, "notificationPerSubject", `apple:${sub}`);
			const issuedAt = Number(verified.claims.iat);
			const fresh = await consumeOnce(
				rt,
				APPLE_NOTIFICATION_PURPOSE,
				payload,
				Math.max(
					verified.expiresAt ?? 0,
					Math.floor(Date.now() / 1000) + APPLE_NOTIFICATION_RETENTION_SECONDS,
				),
			);
			const [identity] = await rt.store.query<{
				id: string;
				user_id: string;
				created_at: string;
				updated_at: string;
			}>(
				`SELECT id, user_id, created_at, updated_at FROM ${rt.tables.identities} WHERE provider = 'apple' AND provider_user_id = ?`,
				[sub],
			);
			// An event from before the identity last signed in is stale: the user
			// consented again since, e.g. a replayed or delayed delivery.
			const eventTime =
				typeof event.event_time === "number"
					? event.event_time
					: issuedAt * 1000;
			if (
				!fresh ||
				!identity ||
				!(
					eventTime >=
					Math.max(
						Date.parse(identity.created_at),
						Date.parse(identity.updated_at),
					)
				)
			) {
				return c.json({ success: true });
			}
			try {
				await applyAppleEvent(rt, identity, event.type, event.email);
			} catch (error) {
				// Let Apple's retry of this delivery through. A failure to release
				// it must not hide why the event failed.
				await forgetOnce(rt, APPLE_NOTIFICATION_PURPOSE, payload).catch(
					(releaseError: unknown) => {
						rt.onWarning?.("Apple notification could not be released", {
							provider: "apple",
							sub,
							error:
								releaseError instanceof Error
									? releaseError.message
									: String(releaseError),
						});
					},
				);
				throw error;
			}
			return c.json({ success: true });
		}),
	);

	async function applyAppleEvent(
		rt: AuthRuntime,
		identity: { id: string; user_id: string },
		type: string,
		email: unknown,
	): Promise<void> {
		switch (type) {
			case "consent-revoked":
			case "account-delete": {
				await rt.store.execute(
					`UPDATE ${rt.tables.sessions} SET revoked = 1 WHERE user_id = ?`,
					[identity.user_id],
				);
				await rt.store.execute(
					`DELETE FROM ${rt.tables.identities} WHERE id = ?`,
					[identity.id],
				);
				const user = await findUserById(rt, identity.user_id);
				if (user) {
					notify(rt, "afterIdentityRevoked", {
						user: toPublicUser(user),
						provider: "apple",
						reason: type,
					});
				}
				break;
			}
			case "email-disabled":
			case "email-enabled":
				await rt.store.execute(
					`UPDATE ${rt.tables.identities} SET email = COALESCE(?, email), email_verified = ?, updated_at = ? WHERE id = ?`,
					[
						typeof email === "string" ? email : null,
						type === "email-enabled" ? 1 : 0,
						now(),
						identity.id,
					],
				);
				break;
			default:
				break;
		}
	}

	app.post(
		"/users/sign-in-methods",
		handle(async (c, rt) => {
			c.header("Cache-Control", "no-store");
			// No session is checked: this answers for any user of the project, so
			// only the app's own server code may ask.
			if (isBrowserRequest(c)) {
				throw new AuthHttpError(
					403,
					"Sign-in methods are only available to server-side code",
					"server_only",
				);
			}
			const userIds = (await readJson(c)).userIds;
			if (
				!Array.isArray(userIds) ||
				userIds.length > MAX_SIGN_IN_METHOD_USERS ||
				!userIds.every((id) => typeof id === "string" && id.length > 0)
			) {
				throw new AuthHttpError(
					400,
					`userIds must be a list of up to ${MAX_SIGN_IN_METHOD_USERS} user IDs`,
					"invalid_request",
				);
			}
			const ids = [...new Set(userIds as string[])];
			if (ids.length === 0) {
				return c.json({ users: [] });
			}
			const placeholders = ids.map(() => "?").join(", ");
			const [users, identities, passkeys] = await Promise.all([
				rt.store.query<{ id: string; password_hash: string | null }>(
					`SELECT id, password_hash FROM ${rt.tables.users} WHERE id IN (${placeholders})`,
					ids,
				),
				rt.store.query<{ user_id: string; provider: string }>(
					`SELECT DISTINCT user_id, provider FROM ${rt.tables.identities} WHERE user_id IN (${placeholders})`,
					ids,
				),
				rt.store.query<{ user_id: string; count: number }>(
					`SELECT user_id, COUNT(*) AS count FROM ${rt.tables.passkeys} WHERE user_id IN (${placeholders}) GROUP BY user_id`,
					ids,
				),
			]);
			const providersByUser = new Map<string, AuthProviderId[]>();
			for (const identity of identities) {
				if (isAuthProviderId(identity.provider)) {
					const providers = providersByUser.get(identity.user_id) ?? [];
					providers.push(identity.provider);
					providersByUser.set(identity.user_id, providers);
				}
			}
			const passkeysByUser = new Map(
				passkeys.map((row) => [row.user_id, Number(row.count)]),
			);
			return c.json({
				users: users.map((user) => ({
					userId: user.id,
					password: Boolean(user.password_hash),
					providers: [...new Set(providersByUser.get(user.id))].sort(),
					passkeys: passkeysByUser.get(user.id) ?? 0,
				})),
			});
		}),
	);

	app.post(
		"/passkey/register/options",
		handle(async (c, rt) => {
			requirePasskeys(rt);
			await rateLimit(rt, "challengePerIp", rt.clientIp);
			const origin = requestOrigin(c, rt);
			const rpId = passkeyRpId(rt, origin);
			const body = await readJson(c);
			const signedIn = await currentUser(c, rt);

			let flow: Omit<PasskeyRegisterFlow, "challenge" | "rpId">;
			let excludeCredentials: {
				id: string;
				transports?: AuthenticatorTransportFuture[];
			}[] = [];
			if (signedIn) {
				flow = {
					kind: "passkey-register",
					origin,
					userId: signedIn.id,
					email: signedIn.email,
					newUser: false,
					metadata: null,
				};
				const existing = await rt.store.query<StoredPasskey>(
					`SELECT id, transports FROM ${rt.tables.passkeys} WHERE user_id = ?`,
					[signedIn.id],
				);
				excludeCredentials = existing.map((passkey) => ({
					id: passkey.id,
					transports: passkey.transports
						? (JSON.parse(passkey.transports) as AuthenticatorTransportFuture[])
						: undefined,
				}));
			} else {
				requireSignups(rt);
				const email = normalizeEmail(requireString(body, "email", "Email"));
				const emailError = validateEmail(email);
				if (emailError) {
					throw new AuthHttpError(400, emailError, "invalid_email");
				}
				const metadata = readMetadata(body, rt.settings.requireName);
				if (await findUserByEmail(rt, email)) {
					throw new AuthHttpError(
						409,
						"An account with this email already exists. Sign in first, then add a passkey.",
						"user_exists",
					);
				}
				await assertSignupAllowed(rt, email);
				flow = {
					kind: "passkey-register",
					origin,
					userId: randomUUID(),
					email,
					newUser: true,
					metadata: await approveSignUp(rt, {
						email,
						metadata,
						...PASSKEY_SOURCE,
					}),
				};
			}

			const optionsJSON = await generateRegistrationOptions({
				rpName: rt.rpName,
				rpID: rpId,
				userName: flow.email,
				userID: new TextEncoder().encode(flow.userId),
				attestationType: "none",
				excludeCredentials,
				authenticatorSelection: {
					residentKey: "required",
					userVerification: "preferred",
				},
			});
			setFlowCookie(c, rt, {
				...flow,
				rpId,
				challenge: optionsJSON.challenge,
			});
			return c.json({ options: optionsJSON });
		}),
	);

	app.post(
		"/passkey/register/verify",
		handle(async (c, rt) => {
			requirePasskeys(rt);
			const flow = takeFlow<PasskeyRegisterFlow>(c, rt, "passkey-register");
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const body = await readJson(c);
			let verification;
			try {
				verification = await verifyRegistrationResponse({
					response: body.response as RegistrationResponseJSON,
					expectedChallenge: flow.challenge,
					expectedOrigin: flow.origin,
					expectedRPID: flow.rpId,
					requireUserVerification: false,
				});
			} catch {
				verification = { verified: false, registrationInfo: undefined };
			}
			if (!verification.verified || !verification.registrationInfo) {
				throw new AuthHttpError(
					400,
					"Passkey registration failed",
					"passkey_failed",
				);
			}

			let user: StoredUser;
			if (flow.newUser) {
				if (await findUserByEmail(rt, flow.email)) {
					throw new AuthHttpError(409, "User already exists", "user_exists");
				}
				user = await createUser(
					rt,
					{
						id: flow.userId,
						email: flow.email,
						emailVerified: false,
						passwordHash: "",
						metadata: flow.metadata,
					},
					PASSKEY_SOURCE,
					true,
				);
			} else {
				const signedIn = await requireUser(c, rt);
				if (signedIn.id !== flow.userId) {
					throw new AuthHttpError(401, "Not signed in", "unauthorized");
				}
				user = signedIn;
			}

			const { credential, credentialDeviceType, credentialBackedUp } =
				verification.registrationInfo;
			const name =
				typeof body.name === "string" && body.name.trim()
					? body.name.trim().slice(0, 100)
					: null;
			const createdAt = now();
			await insertForUser(rt, user, rt.tables.passkeys, {
				id: credential.id,
				user_id: user.id,
				public_key: Buffer.from(credential.publicKey).toString("base64url"),
				counter: credential.counter,
				transports: credential.transports
					? JSON.stringify(credential.transports)
					: null,
				device_type: credentialDeviceType,
				backed_up: credentialBackedUp ? 1 : 0,
				name,
				created_at: createdAt,
			});
			if (flow.newUser) {
				await signIn(c, rt, user, { ...PASSKEY_SOURCE, newUser: true });
			}
			return c.json({
				user: toPublicUser(user),
				passkey: { id: credential.id, name, createdAt },
			});
		}),
	);

	app.post(
		"/passkey/login/options",
		handle(async (c, rt) => {
			requirePasskeys(rt);
			await rateLimit(rt, "challengePerIp", rt.clientIp);
			const origin = requestOrigin(c, rt);
			const rpId = passkeyRpId(rt, origin);
			const optionsJSON = await generateAuthenticationOptions({
				rpID: rpId,
				userVerification: "preferred",
			});
			const flow: PasskeyLoginFlow = {
				kind: "passkey-login",
				challenge: optionsJSON.challenge,
				origin,
				rpId,
			};
			setFlowCookie(c, rt, flow);
			return c.json({ options: optionsJSON });
		}),
	);

	app.post(
		"/passkey/login/verify",
		handle(async (c, rt) => {
			requirePasskeys(rt);
			const flow = takeFlow<PasskeyLoginFlow>(c, rt, "passkey-login");
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const body = await readJson(c);
			const response = body.response as AuthenticationResponseJSON | undefined;
			if (!response || typeof response.id !== "string") {
				throw new AuthHttpError(
					400,
					"Missing passkey response",
					"invalid_request",
				);
			}
			const passkeys = await rt.store.query<StoredPasskey>(
				`SELECT * FROM ${rt.tables.passkeys} WHERE id = ?`,
				[response.id],
			);
			const passkey = passkeys[0];
			const user = passkey
				? await findUserOf(rt, "passkeys", passkey.id)
				: undefined;
			if (!passkey || !user) {
				throw new AuthHttpError(401, "Unknown passkey", "invalid_credentials");
			}
			let verification;
			try {
				verification = await verifyAuthenticationResponse({
					response,
					expectedChallenge: flow.challenge,
					expectedOrigin: flow.origin,
					expectedRPID: flow.rpId,
					requireUserVerification: false,
					credential: {
						id: passkey.id,
						publicKey: base64UrlToBytes(passkey.public_key),
						counter: passkey.counter,
						transports: passkey.transports
							? (JSON.parse(
									passkey.transports,
								) as AuthenticatorTransportFuture[])
							: undefined,
					},
				});
			} catch {
				verification = null;
			}
			if (!verification?.verified) {
				recordSignIn(rt, {
					...PASSKEY_SOURCE,
					userId: user.id,
					result: "failed",
				});
				throw new AuthHttpError(
					401,
					"Passkey verification failed",
					"invalid_credentials",
				);
			}
			await rt.store.execute(
				`UPDATE ${rt.tables.passkeys} SET counter = ?, last_used_at = ? WHERE id = ?`,
				[verification.authenticationInfo.newCounter, now(), passkey.id],
			);
			if (requiresVerification(rt, user)) {
				recordSignIn(rt, {
					...PASSKEY_SOURCE,
					userId: user.id,
					result: "refused",
				});
			}
			assertEmailVerified(rt, user);
			await signIn(c, rt, user, { ...PASSKEY_SOURCE, newUser: false });
			return c.json({ user: toPublicUser(user) });
		}),
	);

	app.get(
		"/passkeys",
		handle(async (c, rt) => {
			const user = await requireUser(c, rt);
			const passkeys = await rt.store.query<StoredPasskey>(
				`SELECT * FROM ${rt.tables.passkeys} WHERE user_id = ? ORDER BY created_at`,
				[user.id],
			);
			return c.json({
				passkeys: passkeys.map((passkey) => ({
					id: passkey.id,
					name: passkey.name,
					deviceType: passkey.device_type,
					backedUp: passkey.backed_up === 1,
					createdAt: passkey.created_at,
					lastUsedAt: passkey.last_used_at,
				})),
			});
		}),
	);

	app.delete(
		"/passkeys/:id",
		handle(async (c, rt) => {
			const user = await requireUser(c, rt);
			const passkeyId = c.req.param("id") ?? "";
			await assertAnotherSignInMethod(rt, user, { passkeyId });
			await rt.store.execute(
				`DELETE FROM ${rt.tables.passkeys} WHERE id = ? AND user_id = ?`,
				[passkeyId, user.id],
			);
			return c.json({ success: true });
		}),
	);

	app.get(
		"/identities",
		handle(async (c, rt) => {
			const user = await requireUser(c, rt);
			const identities = await rt.store.query<{
				id: string;
				provider: string;
				email: string | null;
				created_at: string;
				has_refresh_token: number;
			}>(
				`SELECT id, provider, email, created_at, refresh_token IS NOT NULL AS has_refresh_token FROM ${rt.tables.identities} WHERE user_id = ? ORDER BY created_at`,
				[user.id],
			);
			return c.json({
				identities: identities.map((identity) => ({
					id: identity.id,
					provider: identity.provider,
					email: identity.email,
					createdAt: identity.created_at,
					hasProviderRefreshToken: Number(identity.has_refresh_token) === 1,
				})),
			});
		}),
	);

	app.delete(
		"/identities/:id",
		handle(async (c, rt) => {
			const user = await requireUser(c, rt);
			const identityId = c.req.param("id") ?? "";
			await assertAnotherSignInMethod(rt, user, { identityId });
			await rt.store.execute(
				`DELETE FROM ${rt.tables.identities} WHERE id = ? AND user_id = ?`,
				[identityId, user.id],
			);
			return c.json({ success: true });
		}),
	);

	return app;
}
