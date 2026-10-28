import { randomUUID } from "node:crypto";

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

import {
	passwordChangedMessage,
	resetPasswordMessage,
	verifyEmailMessage,
} from "./emails.js";
import {
	hostedPageHeaders,
	renderForgotPasswordPage,
	renderHostedPage,
	renderResetPasswordPage,
} from "./hosted-pages.js";
import { OAUTH_PROVIDERS, OAuthError, type OAuthProfile } from "./oauth.js";
import {
	hashPassword,
	normalizeEmail,
	validateEmail,
	validatePasswordStrength,
	verifyDummyPassword,
	verifyPassword,
} from "./password.js";
import { AUTH_RATE_LIMITS, type AuthRateLimitName } from "./rate-limit.js";
import { authSchemaSql } from "./schema.js";
import {
	createEmailVerificationToken,
	createPasswordResetToken,
	createSessionToken,
	FLOW_COOKIE,
	FLOW_TTL_SECONDS,
	hashToken,
	randomId,
	SESSION_COOKIE,
	signFlow,
	verifyEmailVerificationToken,
	verifyFlow,
	verifyPasswordResetToken,
	verifySessionToken,
} from "./tokens.js";
import {
	isAuthProviderId,
	type AuthEmailMessage,
	type AuthProviderId,
	type AuthRuntime,
	type PublicUser,
	type StoredUser,
} from "./types.js";

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class AuthHttpError extends Error {
	public constructor(
		public readonly status: ContentfulStatusCode,
		message: string,
		public readonly code: string,
		public readonly headers: Record<string, string> = {},
	) {
		super(message);
		this.name = "AuthHttpError";
	}
}

export interface CreateAuthRoutesOptions {
	/** Build the per-request runtime (settings, store, secret, origins). */
	resolveRuntime: (c: Context) => Promise<AuthRuntime> | AuthRuntime;
}

export interface AuthEnv {
	Variables: { authRuntime: AuthRuntime };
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
	newUser: boolean;
	metadata: Record<string, unknown> | null;
}

interface PasskeyLoginFlow {
	kind: "passkey-login";
	challenge: string;
	origin: string;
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

const MAX_METADATA_BYTES = 1024;
const ERROR_PARAM = "ploy_auth_error";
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
	const ready = rt.store
		.exec(authSchemaSql(rt.tables))
		.catch((error: unknown) => {
			schemaReady.delete(key);
			throw error;
		});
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
	if (metadata && JSON.stringify(metadata).length > MAX_METADATA_BYTES) {
		throw new AuthHttpError(
			400,
			`metadata must be at most ${MAX_METADATA_BYTES} bytes`,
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
	if (!subject) {
		return;
	}
	const rule = AUTH_RATE_LIMITS[name];
	const result = await rt.rateLimiter.hit(
		`ploy-auth:${rt.scope}:${name}:${subject}`,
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

async function startSession(
	c: AuthContext,
	rt: AuthRuntime,
	user: StoredUser,
): Promise<void> {
	const { token, sessionId, expiresAt } = createSessionToken(
		user.id,
		user.email,
		rt.secret,
		rt.settings.sessionExpiry,
	);
	await rt.store.execute(
		`INSERT INTO ${rt.tables.sessions} (id, user_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[sessionId, user.id, hashToken(token), expiresAt.toISOString(), now()],
	);
	setCookie(c, SESSION_COOKIE, token, {
		httpOnly: true,
		secure: rt.secureCookies,
		sameSite: "Lax",
		path: "/",
		maxAge: rt.settings.sessionExpiry,
	});
}

function sessionToken(c: AuthContext): string | undefined {
	const cookie = getCookie(c, SESSION_COOKIE);
	if (cookie) {
		return cookie;
	}
	const header = c.req.header("Authorization");
	return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
}

async function currentUser(
	c: AuthContext,
	rt: AuthRuntime,
): Promise<StoredUser | null> {
	const token = sessionToken(c);
	if (!token) {
		return null;
	}
	const payload = verifySessionToken(token, rt.secret);
	if (!payload) {
		return null;
	}
	const sessions = await rt.store.query<{ revoked: number; user_id: string }>(
		`SELECT revoked, user_id FROM ${rt.tables.sessions} WHERE token_hash = ?`,
		[hashToken(token)],
	);
	const session = sessions[0];
	if (!session || session.revoked === 1 || session.user_id !== payload.sub) {
		return null;
	}
	return (await findUserById(rt, payload.sub)) ?? null;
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
	setCookie(c, FLOW_COOKIE, signFlow(value, rt.secret), {
		httpOnly: true,
		secure: rt.secureCookies,
		// Apple returns with a cross-site form POST, which drops Lax cookies.
		sameSite: rt.secureCookies ? "None" : "Lax",
		path: "/",
		maxAge: FLOW_TTL_SECONDS,
	});
}

function takeFlow<T extends { kind: string }>(
	c: AuthContext,
	rt: AuthRuntime,
	kind: T["kind"],
): T {
	const flow = verifyFlow<T>(getCookie(c, FLOW_COOKIE), rt.secret);
	deleteCookie(c, FLOW_COOKIE, { path: "/" });
	if (flow?.kind !== kind) {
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
	if (raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\")) {
		return rt.appOrigin ? `${rt.appOrigin}${raw}` : raw;
	}
	try {
		const url = new URL(raw);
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

function requireEmailSender(rt: AuthRuntime): void {
	if (!rt.email) {
		throw new AuthHttpError(
			403,
			"Email is not configured for this app",
			"email_unavailable",
		);
	}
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

async function sendVerificationEmail(
	rt: AuthRuntime,
	user: StoredUser,
	redirect: string | undefined,
): Promise<void> {
	if (!rt.email || !rt.authBaseUrl) {
		return;
	}
	const url = new URL(`${rt.authBaseUrl}/email/verify`);
	url.searchParams.set(
		"token",
		createEmailVerificationToken(user.id, user.email, rt.secret),
	);
	url.searchParams.set("redirect", resolveRedirect(rt, redirect));
	await deliver(
		rt,
		verifyEmailMessage({
			appName: rt.rpName,
			to: user.email,
			url: url.toString(),
		}),
		"verify_email",
	);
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
		}),
		"reset_password",
	);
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
 * Find or create the user for a verified OAuth profile.
 *
 * 1. A known identity (provider + provider user id) signs straight in.
 * 2. A signed-in user gets the identity linked to their account.
 * 3. A provider-verified email matching an existing user links to that user.
 *    If that account's email was never verified, its password, passkeys and
 *    sessions are dropped first: whoever registered the address without
 *    owning it loses access (pre-account-takeover protection).
 * 4. Otherwise a new user is created when sign-ups are allowed.
 */
export async function resolveOAuthUser(
	rt: AuthRuntime,
	provider: AuthProviderId,
	profile: OAuthProfile,
	signedInUserId: string | null,
): Promise<StoredUser> {
	const { users, identities, passkeys, sessions } = rt.tables;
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
		const user = await findUserById(rt, existing[0].user_id);
		if (!user) {
			throw new OAuthError("Linked account no longer exists");
		}
		return user;
	}

	const linkIdentity = async (userId: string) => {
		await rt.store.execute(
			`INSERT INTO ${identities} (id, user_id, provider, provider_user_id, email, email_verified, profile, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				randomUUID(),
				userId,
				provider,
				profile.providerUserId,
				email,
				profile.emailVerified ? 1 : 0,
				profileJson,
				timestamp,
				timestamp,
			],
		);
	};

	if (signedInUserId) {
		const user = await findUserById(rt, signedInUserId);
		if (user) {
			await linkIdentity(user.id);
			return user;
		}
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
		if (user.email_verified !== 1) {
			await rt.store.execute(
				`UPDATE ${users} SET password_hash = '', email_verified = 1, updated_at = ? WHERE id = ?`,
				[timestamp, user.id],
			);
			await rt.store.execute(`DELETE FROM ${passkeys} WHERE user_id = ?`, [
				user.id,
			]);
			await rt.store.execute(
				`UPDATE ${sessions} SET revoked = 1 WHERE user_id = ?`,
				[user.id],
			);
		}
		await linkIdentity(user.id);
		return (await findUserById(rt, user.id)) ?? user;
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
	const created = await insertUser(rt, {
		email,
		emailVerified: profile.emailVerified,
		passwordHash: "",
		metadata: Object.keys(metadata).length > 0 ? metadata : null,
	});
	await linkIdentity(created.id);
	return created;
}

/**
 * Refuse to remove a user's last way to sign in. Password sign-in only counts
 * while it is enabled for the project.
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
 * Ploy Auth HTTP routes. Mounted at `/_ploy/auth` on deployments (through the
 * internal service) and at `/auth` on the local emulator.
 */
export function createAuthRoutes(
	options: CreateAuthRoutesOptions,
): Hono<AuthEnv> {
	const app = new Hono<AuthEnv>();

	app.use("*", async (c, next) => {
		const rt = await options.resolveRuntime(c);
		await ensureSchema(rt);
		c.set("authRuntime", rt);
		await next();
	});

	const handle =
		(fn: (c: AuthContext, rt: AuthRuntime) => Promise<Response>) =>
		async (c: AuthContext) => {
			try {
				return await fn(c, c.get("authRuntime"));
			} catch (error) {
				if (error instanceof AuthHttpError) {
					return c.json(errorBody(error), error.status, error.headers);
				}
				throw error;
			}
		};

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
					providers,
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
						nonce,
					}),
					200,
					hostedPageHeaders(nonce),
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

	app.post(
		"/signup",
		handle(async (c, rt) => {
			requirePassword(rt);
			requireSignups(rt);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const body = await readJson(c);
			const email = readEmail(body);
			const password = requireString(body, "password", "Password");
			const passwordError = validatePasswordStrength(password);
			if (passwordError) {
				throw new AuthHttpError(400, passwordError, "weak_password");
			}
			const metadata = readMetadata(body, rt.settings.requireName);
			if (await findUserByEmail(rt, email)) {
				throw new AuthHttpError(409, "User already exists", "user_exists");
			}
			const user = await insertUser(rt, {
				email,
				emailVerified: false,
				passwordHash: await hashPassword(password),
				metadata,
			});
			await sendVerificationEmail(rt, user, optionalString(body, "redirect"));
			if (requiresVerification(rt, user)) {
				return c.json({
					user: toPublicUser(user),
					emailVerificationRequired: true,
				});
			}
			await startSession(c, rt, user);
			return c.json({ user: toPublicUser(user) });
		}),
	);

	app.post(
		"/signin",
		handle(async (c, rt) => {
			requirePassword(rt);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const body = await readJson(c);
			const email = normalizeEmail(requireString(body, "email", "Email"));
			const password = requireString(body, "password", "Password");
			await rateLimit(rt, "signinPerEmail", email);
			const user = await findUserByEmail(rt, email);
			if (!user?.password_hash) {
				await verifyDummyPassword(password);
				throw new AuthHttpError(
					401,
					"Invalid credentials",
					"invalid_credentials",
				);
			}
			const result = await verifyPassword(password, user.password_hash);
			if (!result.valid) {
				throw new AuthHttpError(
					401,
					"Invalid credentials",
					"invalid_credentials",
				);
			}
			if (result.needsRehash) {
				await rt.store.execute(
					`UPDATE ${rt.tables.users} SET password_hash = ?, updated_at = ? WHERE id = ?`,
					[await hashPassword(password), now(), user.id],
				);
			}
			assertEmailVerified(rt, user);
			await startSession(c, rt, user);
			return c.json({ user: toPublicUser(user) });
		}),
	);

	app.post(
		"/email/verify/request",
		handle(async (c, rt) => {
			requireEmailSender(rt);
			await rateLimit(rt, "emailPerIp", rt.clientIp);
			const body = await readJson(c);
			const email = readEmail(body);
			await rateLimit(rt, "emailPerAddress", email);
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
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const target = resolveRedirect(rt, c.req.query("redirect"));
			const payload = verifyEmailVerificationToken(
				c.req.query("token"),
				rt.secret,
			);
			const user = payload ? await findUserById(rt, payload.sub) : undefined;
			if (!payload || user?.email !== payload.email) {
				return c.redirect(withError(target, "invalid_token"), 302);
			}
			if (user.email_verified !== 1) {
				await rt.store.execute(
					`UPDATE ${rt.tables.users} SET email_verified = 1, updated_at = ? WHERE id = ? AND email = ?`,
					[now(), user.id, user.email],
				);
			}
			return c.redirect(withStatus(target, "email_verified"), 302);
		}),
	);

	app.post(
		"/password/forgot",
		handle(async (c, rt) => {
			requirePassword(rt);
			requireEmailSender(rt);
			await rateLimit(rt, "emailPerIp", rt.clientIp);
			const body = await readJson(c);
			const email = readEmail(body);
			await rateLimit(rt, "emailPerAddress", email);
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
		handle(async (c, rt) => {
			requirePassword(rt);
			await rateLimit(rt, "credentialPerIp", rt.clientIp);
			const body = await readJson(c);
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
			// Following the link proves the user owns the address.
			await rt.store.execute(
				`UPDATE ${rt.tables.users} SET password_hash = ?, email_verified = 1, updated_at = ? WHERE id = ? AND password_hash = ?`,
				[passwordHash, now(), user.id, user.password_hash],
			);
			const updated = await findUserById(rt, user.id);
			if (updated?.password_hash !== passwordHash) {
				throw invalid;
			}
			await rt.store.execute(
				`UPDATE ${rt.tables.sessions} SET revoked = 1 WHERE user_id = ?`,
				[user.id],
			);
			await deliver(
				rt,
				passwordChangedMessage({ appName: rt.rpName, to: user.email }),
				"password_changed",
			);
			return c.json({ success: true });
		}),
	);

	app.post(
		"/signout",
		handle(async (c, rt) => {
			await rateLimit(rt, "sessionPerIp", rt.clientIp);
			const token = sessionToken(c);
			if (token && verifySessionToken(token, rt.secret)) {
				await rt.store.execute(
					`UPDATE ${rt.tables.sessions} SET revoked = 1 WHERE token_hash = ?`,
					[hashToken(token)],
				);
			}
			deleteCookie(c, SESSION_COOKIE, { path: "/" });
			return c.json({ success: true });
		}),
	);

	app.get(
		"/me",
		handle(async (c, rt) => {
			await rateLimit(rt, "sessionPerIp", rt.clientIp);
			const token = sessionToken(c);
			if (!token) {
				throw new AuthHttpError(401, "Missing authentication", "unauthorized");
			}
			const user = await currentUser(c, rt);
			if (!user) {
				throw new AuthHttpError(
					401,
					"Invalid or expired session",
					"unauthorized",
				);
			}
			return c.json({ user: toPublicUser(user) });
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
		const params =
			c.req.method === "POST"
				? Object.fromEntries(
						Object.entries(await c.req.parseBody()).filter(
							(entry): entry is [string, string] =>
								typeof entry[1] === "string",
						),
					)
				: c.req.query();
		const flow = verifyFlow<OAuthFlow>(getCookie(c, FLOW_COOKIE), rt.secret);
		deleteCookie(c, FLOW_COOKIE, { path: "/" });
		const fallback = resolveRedirect(rt, undefined);
		if (
			flow?.kind !== "oauth" ||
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
			const profile = await OAUTH_PROVIDERS[flow.provider].exchange({
				credentials,
				redirectUri: `${rt.authBaseUrl}/callback/${flow.provider}`,
				code: params.code,
				codeVerifier: flow.codeVerifier,
				user: params.user,
				fetch: rt.fetch ?? fetch,
			});
			const signedIn = await currentUser(c, rt);
			const user = await resolveOAuthUser(
				rt,
				flow.provider,
				profile,
				signedIn?.id ?? null,
			);
			await startSession(c, rt, user);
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
	});
	app.get("/callback/:provider", callback);
	app.post("/callback/:provider", callback);

	app.post(
		"/passkey/register/options",
		handle(async (c, rt) => {
			requirePasskeys(rt);
			await rateLimit(rt, "challengePerIp", rt.clientIp);
			const origin = requestOrigin(c, rt);
			const body = await readJson(c);
			const signedIn = await currentUser(c, rt);

			let flow: Omit<PasskeyRegisterFlow, "challenge">;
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
				flow = {
					kind: "passkey-register",
					origin,
					userId: randomUUID(),
					email,
					newUser: true,
					metadata,
				};
			}

			const optionsJSON = await generateRegistrationOptions({
				rpName: rt.rpName,
				rpID: new URL(origin).hostname,
				userName: flow.email,
				userID: new TextEncoder().encode(flow.userId),
				attestationType: "none",
				excludeCredentials,
				authenticatorSelection: {
					residentKey: "required",
					userVerification: "preferred",
				},
			});
			setFlowCookie(c, rt, { ...flow, challenge: optionsJSON.challenge });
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
					expectedRPID: new URL(flow.origin).hostname,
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
				user = await insertUser(rt, {
					id: flow.userId,
					email: flow.email,
					emailVerified: false,
					passwordHash: "",
					metadata: flow.metadata,
				});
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
			await rt.store.execute(
				`INSERT INTO ${rt.tables.passkeys} (id, user_id, public_key, counter, transports, device_type, backed_up, name, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					credential.id,
					user.id,
					Buffer.from(credential.publicKey).toString("base64url"),
					credential.counter,
					credential.transports ? JSON.stringify(credential.transports) : null,
					credentialDeviceType,
					credentialBackedUp ? 1 : 0,
					name,
					createdAt,
				],
			);
			if (flow.newUser) {
				await startSession(c, rt, user);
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
			const optionsJSON = await generateAuthenticationOptions({
				rpID: new URL(origin).hostname,
				userVerification: "preferred",
			});
			const flow: PasskeyLoginFlow = {
				kind: "passkey-login",
				challenge: optionsJSON.challenge,
				origin,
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
				? await findUserById(rt, passkey.user_id)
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
					expectedRPID: new URL(flow.origin).hostname,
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
			assertEmailVerified(rt, user);
			await startSession(c, rt, user);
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
			}>(
				`SELECT id, provider, email, created_at FROM ${rt.tables.identities} WHERE user_id = ? ORDER BY created_at`,
				[user.id],
			);
			return c.json({
				identities: identities.map((identity) => ({
					id: identity.id,
					provider: identity.provider,
					email: identity.email,
					createdAt: identity.created_at,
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
