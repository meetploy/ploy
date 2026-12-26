import { AUTH_SESSION_DEFAULTS, AUTH_SESSION_LIMITS } from "@meetploy/shared";

import { openProviderToken, sealProviderToken } from "./provider-tokens.js";
import { sessionLifetime } from "./session.js";
import {
	authMarks,
	HOUR_MS,
	isCutTime,
	markKey,
	storedEnd,
	storedNow,
} from "./stored-times.js";
import {
	createAccessToken,
	createRefreshToken,
	hashToken,
	randomId,
	REFRESH_TOKEN_PREFIX,
	verifySessionToken,
} from "./tokens.js";
import { insertForUser } from "./user-rows.js";

import type { AuthRuntime, AuthSettings, StoredUser } from "./types.js";

/** The token pair of a native session. Times are ISO 8601. */
export interface NativeSessionTokens {
	accessToken: string;
	accessExpiresAt: string;
	refreshToken: string;
	refreshExpiresAt: string;
}

/**
 * A refresh token used again within this window gets the same successor, so
 * a client that lost the response to a refresh can retry it.
 */
export const REFRESH_TOKEN_REUSE_GRACE_MS = 10 * 1000;
/** A session may link another sign-in method only this soon after sign-in. */
export const LINK_SESSION_MAX_AGE_MS = 10 * 60 * 1000;
/** How long a request that lost a refresh race waits for the winner. */
const REFRESH_RACE_WAIT_MS = 3000;
const SUCCESSOR_KEY_INFO = "ploy-auth-refresh-successor:v1";
const PENDING_SUCCESSOR = "pending:";

export class NativeSessionError extends Error {
	public constructor(
		message: string,
		public readonly code: "invalid_grant" | "refresh_token_reused",
	) {
		super(message);
		this.name = "NativeSessionError";
	}
}

/** Seconds an access token is valid, within the allowed bounds. */
export function accessTokenTtl(settings: AuthSettings): number {
	const { min, max } = AUTH_SESSION_LIMITS.accessTokenTtl;
	const ttl = settings.accessTokenTtl ?? AUTH_SESSION_DEFAULTS.accessTokenTtl;
	return Math.min(max, Math.max(min, Math.floor(ttl)));
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

/**
 * When the session ends unless it is refreshed again: the idle timeout from
 * now, never past the absolute maximum counted from sign-in.
 */
function nextSessionExpiry(
	rt: AuthRuntime,
	createdAt: number,
	now: number,
): number {
	return Math.min(
		storedEnd(rt, now, rt.settings.sessionExpiry * 1000),
		storedEnd(rt, createdAt, sessionLifetime(rt.settings) * 1000),
	);
}

async function mintTokens(
	rt: AuthRuntime,
	user: Pick<StoredUser, "id" | "email">,
	sessionId: string,
	expiresAt: number,
	now: number,
): Promise<{ tokens: NativeSessionTokens; refreshId: string }> {
	const ttl = Math.max(
		1,
		Math.min(accessTokenTtl(rt.settings), Math.floor((expiresAt - now) / 1000)),
	);
	const access = createAccessToken(
		user.id,
		user.email,
		rt.secret,
		sessionId,
		ttl,
	);
	const refreshToken = createRefreshToken();
	const refreshId = randomId();
	await rt.store.execute(
		`INSERT INTO ${rt.tables.refreshTokens} (id, session_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[
			refreshId,
			sessionId,
			hashToken(refreshToken),
			iso(expiresAt),
			storedNow(rt),
		],
	);
	return {
		refreshId,
		tokens: {
			accessToken: access.token,
			accessExpiresAt: access.expiresAt.toISOString(),
			refreshToken,
			refreshExpiresAt: iso(expiresAt),
		},
	};
}

/**
 * Start a native session for a user who just signed in; `checkedHash` as in
 * `insertForUser`.
 */
export async function issueNativeSession(
	rt: AuthRuntime,
	user: Pick<StoredUser, "id" | "email" | "email_verified">,
	checkedHash?: string,
): Promise<NativeSessionTokens> {
	const now = Date.now();
	const sessionId = randomId();
	const expiresAt = nextSessionExpiry(rt, now, now);
	// The access token is minted first so its hash can be the session's.
	const ttl = Math.min(
		accessTokenTtl(rt.settings),
		Math.floor((expiresAt - now) / 1000),
	);
	const access = createAccessToken(
		user.id,
		user.email,
		rt.secret,
		sessionId,
		ttl,
	);
	await insertForUser(
		rt,
		user,
		rt.tables.sessions,
		{
			id: sessionId,
			user_id: user.id,
			token_hash: hashToken(access.token),
			expires_at: iso(expiresAt),
			created_at: storedNow(rt),
			transport: "token",
		},
		checkedHash,
	);
	if (rt.anonymous) {
		// Without it, linking another sign-in method asks to sign in again.
		await authMarks(rt)
			.set(
				markKey(rt, "sign-in", sessionId),
				"1",
				LINK_SESSION_MAX_AGE_MS / 1000,
			)
			.catch(() => undefined);
	}
	const refreshToken = createRefreshToken();
	await rt.store.execute(
		`INSERT INTO ${rt.tables.refreshTokens} (id, session_id, token_hash, expires_at, created_at)
		 VALUES (?, ?, ?, ?, ?)`,
		[
			randomId(),
			sessionId,
			hashToken(refreshToken),
			iso(expiresAt),
			storedNow(rt),
		],
	);
	return {
		accessToken: access.token,
		accessExpiresAt: access.expiresAt.toISOString(),
		refreshToken,
		refreshExpiresAt: iso(expiresAt),
	};
}

interface RefreshRow {
	id: string;
	session_id: string;
	expires_at: string;
	used_at: string | null;
	successor: string | null;
	user_id: string;
	revoked: number;
	transport: string | null;
	session_expires_at: string;
	session_created_at: string;
}

async function findRefreshRow(
	rt: AuthRuntime,
	where: string,
	value: string,
): Promise<RefreshRow | undefined> {
	const { refreshTokens, sessions } = rt.tables;
	const rows = await rt.store.query<RefreshRow>(
		`SELECT r.id, r.session_id, r.expires_at, r.used_at, r.successor,
		        s.user_id, s.revoked, s.transport,
		        s.expires_at AS session_expires_at, s.created_at AS session_created_at
		 FROM ${refreshTokens} r JOIN ${sessions} s ON s.id = r.session_id
		 WHERE r.${where} = ?`,
		[value],
	);
	return rows[0];
}

function invalidGrant(): NativeSessionError {
	return new NativeSessionError(
		"The refresh token is invalid or expired",
		"invalid_grant",
	);
}

export async function revokeSessionById(
	rt: AuthRuntime,
	sessionId: string,
): Promise<void> {
	await rt.store.execute(
		`UPDATE ${rt.tables.sessions} SET revoked = 1 WHERE id = ?`,
		[sessionId],
	);
}

function openSuccessor(
	rt: AuthRuntime,
	rowId: string,
	successor: string | null,
): NativeSessionTokens | null {
	if (!successor || successor.startsWith(PENDING_SUCCESSOR)) {
		return null;
	}
	const opened = openProviderToken(
		rt.secret,
		`refresh:${rowId}`,
		successor,
		SUCCESSOR_KEY_INFO,
	);
	return opened ? (JSON.parse(opened) as NativeSessionTokens) : null;
}

/**
 * What a used token's row says about its grace window. A row that only has the
 * hour has a mark instead, which lasts as long as the window and holds the
 * successor.
 */
async function graceWindow(
	rt: AuthRuntime,
	row: RefreshRow,
): Promise<{ open: boolean; successor: string | null }> {
	if (row.used_at !== null && isCutTime(row.used_at) && rt.marks) {
		const successor = await rt.marks.get(markKey(rt, "refresh", row.id));
		return { open: successor !== null, successor };
	}
	return {
		open:
			row.used_at !== null &&
			Date.parse(row.used_at) + REFRESH_TOKEN_REUSE_GRACE_MS >= Date.now(),
		successor: row.successor,
	};
}

/**
 * A refresh token that was already used. Inside the grace window the caller
 * gets the same successor pair; after it, the reuse means the token leaked,
 * so the whole session (every token derived from it) is revoked.
 */
async function reusedRefreshToken(
	rt: AuthRuntime,
	row: RefreshRow,
	now: number,
): Promise<NativeSessionTokens> {
	const deadline = now + REFRESH_RACE_WAIT_MS;
	let current: RefreshRow | undefined = row;
	while (current) {
		if (current.revoked === 1) {
			throw invalidGrant();
		}
		const grace = await graceWindow(rt, current);
		const successor = grace.open
			? openSuccessor(rt, current.id, grace.successor)
			: null;
		if (successor) {
			return successor;
		}
		if (!current.successor?.startsWith(PENDING_SUCCESSOR)) {
			break;
		}
		if (!grace.open || Date.now() > deadline) {
			// The winning request never finished, e.g. after a failed write.
			// That is not a sign of a stolen token, so the session survives.
			throw invalidGrant();
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		current = await findRefreshRow(rt, "id", row.id);
	}
	if (!current) {
		throw invalidGrant();
	}
	await revokeSessionById(rt, row.session_id);
	throw new NativeSessionError(
		"The refresh token was already used. Sign in again.",
		"refresh_token_reused",
	);
}

async function storeSuccessor(
	rt: AuthRuntime,
	rowId: string,
	successor: string | null,
): Promise<void> {
	await rt.store.execute(
		`UPDATE ${rt.tables.refreshTokens} SET successor = ? WHERE id = ?`,
		[successor, rowId],
	);
}

/**
 * Trade a refresh token for a new pair. The old refresh token and access
 * token stop working; the session's idle expiry moves forward, never past its
 * absolute maximum.
 */
export async function rotateRefreshToken(
	rt: AuthRuntime,
	refreshToken: string,
): Promise<{ tokens: NativeSessionTokens; userId: string }> {
	if (!refreshToken.startsWith(REFRESH_TOKEN_PREFIX)) {
		throw invalidGrant();
	}
	const row = await findRefreshRow(rt, "token_hash", hashToken(refreshToken));
	const now = Date.now();
	if (!row || row.revoked === 1 || row.transport !== "token") {
		throw invalidGrant();
	}
	if (row.used_at) {
		return {
			tokens: await reusedRefreshToken(rt, row, now),
			userId: row.user_id,
		};
	}
	if (
		!(Date.parse(row.expires_at) > now) ||
		!(Date.parse(row.session_expires_at) > now)
	) {
		throw invalidGrant();
	}
	// Claim the token; a concurrent refresh that loses waits for the winner.
	const marker = `${PENDING_SUCCESSOR}${randomId()}`;
	const graceKey = rt.anonymous ? markKey(rt, "refresh", row.id) : null;
	if (graceKey) {
		// Before anything changes, so a failure leaves the token as it was.
		await authMarks(rt).claim(
			graceKey,
			PENDING_SUCCESSOR,
			REFRESH_TOKEN_REUSE_GRACE_MS / 1000,
		);
	}
	await rt.store.execute(
		`UPDATE ${rt.tables.refreshTokens} SET used_at = ?, successor = ? WHERE id = ? AND used_at IS NULL`,
		[storedNow(rt), marker, row.id],
	);
	const claimed = await findRefreshRow(rt, "id", row.id);
	if (!claimed || claimed.successor !== marker) {
		if (!claimed) {
			throw invalidGrant();
		}
		return {
			tokens: await reusedRefreshToken(rt, claimed, now),
			userId: row.user_id,
		};
	}
	const [user] = await rt.store.query<Pick<StoredUser, "id" | "email">>(
		`SELECT id, email FROM ${rt.tables.users} WHERE id = ?`,
		[row.user_id],
	);
	if (!user) {
		throw invalidGrant();
	}
	const createdAt = Date.parse(row.session_created_at);
	const expiresAt = nextSessionExpiry(
		rt,
		// Counted from the end of the hour, so no session ends too early.
		isCutTime(row.session_created_at) && !rt.anonymous
			? createdAt + HOUR_MS
			: createdAt,
		now,
	);
	const { tokens } = await mintTokens(rt, user, row.session_id, expiresAt, now);
	await rt.store.execute(
		`UPDATE ${rt.tables.sessions} SET token_hash = ?, expires_at = ? WHERE id = ? AND revoked = 0`,
		[hashToken(tokens.accessToken), iso(expiresAt), row.session_id],
	);
	const successor = sealProviderToken(
		rt.secret,
		`refresh:${row.id}`,
		JSON.stringify(tokens),
		SUCCESSOR_KEY_INFO,
	);
	if (graceKey) {
		// The pair holds its exact time, so it stays out of the database. If the
		// mark cannot hold it either, the row stays pending: a retry fails, but
		// does not look like theft.
		await authMarks(rt)
			.replace(graceKey, successor)
			.then(() => storeSuccessor(rt, row.id, null))
			.catch(() => undefined);
	} else {
		await storeSuccessor(rt, row.id, successor);
	}
	// Successors are only kept for the grace window; used tokens stay as
	// hashes until they expire so a later reuse is still detected.
	await rt.store.execute(
		`UPDATE ${rt.tables.refreshTokens} SET successor = NULL WHERE session_id = ? AND id != ? AND used_at < ? AND successor IS NOT NULL`,
		[row.session_id, row.id, iso(now - REFRESH_TOKEN_REUSE_GRACE_MS)],
	);
	await rt.store.execute(
		`DELETE FROM ${rt.tables.refreshTokens} WHERE session_id = ? AND expires_at < ?`,
		[row.session_id, iso(now)],
	);
	const [session] = await rt.store.query<{ revoked: number }>(
		`SELECT revoked FROM ${rt.tables.sessions} WHERE id = ?`,
		[row.session_id],
	);
	if (session?.revoked !== 0) {
		throw invalidGrant();
	}
	return { tokens, userId: user.id };
}

/**
 * The session an access or refresh token belongs to, ended or not, or null
 * when the token matches none. Takes one indexed query at most.
 */
export async function findNativeSession(
	rt: AuthRuntime,
	token: string,
): Promise<{ id: string; userId: string; revoked: boolean } | null> {
	if (token.startsWith(REFRESH_TOKEN_PREFIX)) {
		const row = await findRefreshRow(rt, "token_hash", hashToken(token));
		return row
			? {
					id: row.session_id,
					userId: row.user_id,
					revoked: row.revoked === 1,
				}
			: null;
	}
	// An expired access token still names its session; the signature is
	// checked all the same.
	const id = verifySessionToken(token, rt.secret, { allowExpired: true })?.jti;
	if (!id) {
		return null;
	}
	const [session] = await rt.store.query<{ user_id: string; revoked: number }>(
		`SELECT user_id, revoked FROM ${rt.tables.sessions} WHERE id = ?`,
		[id],
	);
	return session
		? { id, userId: session.user_id, revoked: session.revoked === 1 }
		: null;
}
