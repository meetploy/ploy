import { randomUUID } from "node:crypto";

import {
	AUTH_SIGN_IN_RECORD_RETENTION_DAYS,
	canonicalIp,
	describeUserAgent,
} from "@meetploy/shared";

import { openProviderToken, sealProviderToken } from "./provider-tokens.js";

import type { AuthRuntime, AuthStore } from "./types.js";
import type { AuthMethod } from "@meetploy/types";

/**
 * Created in a project's auth database with its first record, so databases of
 * projects that never turn sign-in records on do not change.
 */
export const SIGN_IN_RECORDS_TABLE = "ploy_sign_in_records";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = 24 * 60 * 60;
const CLIENT_KEY_INFO = "ploy-auth-sign-in-record:v1";

/**
 * Records written per day; later ones are dropped. Failed sign-ins have their
 * own budgets, so guessing cannot push out records of real sign-ins.
 */
export const SIGN_IN_RECORD_LIMITS = {
	user: { success: 50, failed: 20 },
	project: { success: 20_000, failed: 2000 },
} as const;
/**
 * Records being written per project in this process; more are dropped. Keeps a
 * hung database from piling up statements that its sign-ins wait behind, and
 * from costing other projects their records.
 */
const MAX_IN_FLIGHT = 10;

const DELETE_BATCH_SIZE = 1000;
const MAX_DELETE_BATCHES = 50;

export type SignInRecordResult =
	| "success"
	/** A wrong password, code or passkey signature. */
	| "failed"
	/** Correct, but the email is not verified or the app's hook said no. */
	| "refused";

export interface SignInRecordInput {
	userId: string;
	method: AuthMethod;
	provider: string | null;
	result: SignInRecordResult;
}

interface RecordClient {
	address: string | null;
	browser: string | null;
}

async function createTable(rt: AuthRuntime): Promise<void> {
	await rt.store.exec(`
CREATE TABLE IF NOT EXISTS ${SIGN_IN_RECORDS_TABLE} (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES ${rt.tables.users}(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  provider TEXT,
  result TEXT NOT NULL,
  client TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${SIGN_IN_RECORDS_TABLE}_project ON ${SIGN_IN_RECORDS_TABLE}(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_${SIGN_IN_RECORDS_TABLE}_user ON ${SIGN_IN_RECORDS_TABLE}(user_id, created_at);
`);
}

async function tableExists(store: Pick<AuthStore, "query">): Promise<boolean> {
	const rows = await store.query<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
		[SIGN_IN_RECORDS_TABLE],
	);
	return rows.length > 0;
}

/** Counted per user first, so one user cannot use up the project's budget. */
async function withinLimits(
	rt: AuthRuntime,
	input: SignInRecordInput,
): Promise<boolean> {
	const kind = input.result === "success" ? "success" : "failed";
	for (const [subject, limit] of [
		[`user:${input.userId}`, SIGN_IN_RECORD_LIMITS.user[kind]],
		["project", SIGN_IN_RECORD_LIMITS.project[kind]],
	] as const) {
		const result = await rt.rateLimiter.hit(
			`ploy-auth:${rt.scope}:signInRecord:${kind}:${subject}`,
			limit,
			DAY_SECONDS,
		);
		// Without a working counter the writes would be unbounded.
		if (!result.allowed || result.unavailable) {
			return false;
		}
	}
	return true;
}

async function store(rt: AuthRuntime, input: SignInRecordInput): Promise<void> {
	if (!(await withinLimits(rt, input))) {
		return;
	}
	const id = randomUUID();
	// Without request logs, the address serves the rate limits only.
	const client: RecordClient = rt.anonymous
		? { address: null, browser: null }
		: {
				address: canonicalIp(rt.clientIp),
				browser: describeUserAgent(rt.userAgent),
			};
	// Address and browser are sealed with the project's auth secret: whoever can
	// query the database, and other projects sharing it, cannot read them.
	const values = [
		id,
		rt.scope,
		input.userId,
		input.method,
		input.provider,
		input.result,
		sealProviderToken(rt.secret, id, JSON.stringify(client), CLIENT_KEY_INFO),
		new Date().toISOString(),
	];
	if (!(await tableExists(rt.store))) {
		await createTable(rt);
	}
	// The user may have been deleted since.
	await rt.store.execute(
		`INSERT INTO ${SIGN_IN_RECORDS_TABLE} (id, project_id, user_id, method, provider, result, client, created_at)
		 SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ${rt.tables.users} WHERE id = ?)`,
		[...values, input.userId],
	);
}

const inFlight = new Map<string, number>();

/**
 * Record a sign-in in the background when the project keeps sign-in records.
 * The sign-in never waits for the write and never fails with it.
 */
export function recordSignIn(rt: AuthRuntime, input: SignInRecordInput): void {
	const writing = inFlight.get(rt.scope) ?? 0;
	if (!rt.settings.signInRecords || writing >= MAX_IN_FLIGHT) {
		return;
	}
	inFlight.set(rt.scope, writing + 1);
	void store(rt, input)
		.catch((error: unknown) => {
			rt.onWarning?.("Sign-in record not stored", {
				error: error instanceof Error ? error.message : String(error),
			});
		})
		.finally(() => {
			const left = (inFlight.get(rt.scope) ?? 1) - 1;
			if (left > 0) {
				inFlight.set(rt.scope, left);
			} else {
				inFlight.delete(rt.scope);
			}
		});
}

/** Records older than this are expired, whether or not they are deleted yet. */
export function signInRecordsKeptFrom(since: Date, now = new Date()): Date {
	return new Date(
		Math.max(
			since.getTime(),
			now.getTime() - AUTH_SIGN_IN_RECORD_RETENTION_DAYS * DAY_MS,
		),
	);
}

export interface SignInRecord {
	id: string;
	userId: string;
	email: string;
	createdAt: string;
	address: string | null;
	browser: string | null;
	method: string;
	provider: string | null;
	result: SignInRecordResult;
}

/** The project's records, newest first, for its owners and admins. */
export async function listSignInRecordsForAdmin(
	rt: AuthRuntime,
	input: { keptFrom: Date; userId?: string; limit: number; offset: number },
): Promise<{ records: SignInRecord[]; hasMore: boolean }> {
	if (!(await tableExists(rt.store))) {
		return { records: [], hasMore: false };
	}
	const rows = await rt.store.query<{
		id: string;
		user_id: string;
		email: string;
		method: string;
		provider: string | null;
		result: SignInRecordResult;
		client: string | null;
		created_at: string;
	}>(
		`SELECT r.id, r.user_id, u.email, r.method, r.provider, r.result, r.client, r.created_at
		 FROM ${SIGN_IN_RECORDS_TABLE} r JOIN ${rt.tables.users} u ON u.id = r.user_id
		 WHERE r.project_id = ? AND r.created_at >= ?${input.userId ? " AND r.user_id = ?" : ""}
		 ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
		[
			rt.scope,
			input.keptFrom.toISOString(),
			...(input.userId ? [input.userId] : []),
			input.limit + 1,
			input.offset,
		],
	);
	return {
		records: rows.slice(0, input.limit).map((row) => {
			const sealed = openProviderToken(
				rt.secret,
				row.id,
				row.client,
				CLIENT_KEY_INFO,
			);
			const client = sealed ? (JSON.parse(sealed) as RecordClient) : null;
			return {
				id: row.id,
				userId: row.user_id,
				email: row.email,
				createdAt: row.created_at,
				address: client?.address ?? null,
				browser: client?.browser ?? null,
				method: row.method,
				provider: row.provider,
				result: row.result,
			};
		}),
		hasMore: rows.length > input.limit,
	};
}

/** Delete a user's records; the foreign key does it too where enforced. */
export async function deleteUserSignInRecords(
	store: AuthStore,
	userId: string,
): Promise<void> {
	if (await tableExists(store)) {
		await store.execute(
			`DELETE FROM ${SIGN_IN_RECORDS_TABLE} WHERE user_id = ?`,
			[userId],
		);
	}
}

/** `empty`: there was nothing to delete. `partial`: some are left. */
export type SignInRecordCleanup = "empty" | "deleted" | "partial";

/**
 * Delete a project's records from before `keptFrom`, or all of them when it is
 * null, in small batches. Writes nothing when there is nothing to delete.
 */
export async function cleanupSignInRecords(
	store: AuthStore,
	projectId: string,
	keptFrom: Date | null,
): Promise<SignInRecordCleanup> {
	if (!(await tableExists(store))) {
		return "empty";
	}
	const where = `project_id = ?${keptFrom ? " AND created_at < ?" : ""}`;
	const params = [projectId, ...(keptFrom ? [keptFrom.toISOString()] : [])];
	for (let batch = 0; batch < MAX_DELETE_BATCHES; batch++) {
		const left = await store.query(
			`SELECT 1 FROM ${SIGN_IN_RECORDS_TABLE} WHERE ${where} LIMIT 1`,
			params,
		);
		if (left.length === 0) {
			return batch === 0 ? "empty" : "deleted";
		}
		await store.execute(
			`DELETE FROM ${SIGN_IN_RECORDS_TABLE} WHERE id IN (SELECT id FROM ${SIGN_IN_RECORDS_TABLE} WHERE ${where} LIMIT ${DELETE_BATCH_SIZE})`,
			params,
		);
	}
	return "partial";
}
