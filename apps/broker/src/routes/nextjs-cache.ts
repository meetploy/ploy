// Next.js ISR cache: the broker side of `nextjs.cache: isr`.
//
// Deployments reach these routes only through the handler's PloyScopedService
// loopback, whose props pin the runtime path
// `/runtime/<org>/<project>/<deployment>/nextjs-cache/<project>/isr/`. The
// scope (organization, project, deployment) is taken from that path, never
// from the body, and every Redis key is derived from it.
//
// The cache is an optimization, so every failure here fails open: a broken
// Redis, a timeout, an open circuit breaker or a rejected write answers a
// JSON miss or rejection with a non-5xx status and the page renders normally.

import { randomUUID } from "node:crypto";

import { Redis } from "ioredis";

import { extractRuntimeAction } from "@/runtime-scope.js";

import {
	recordNextjsCacheOperation,
	type NextjsCacheOperation,
	type NextjsCacheOutcome,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";

import {
	NextjsCacheCircuitBreaker,
	type CircuitVerdict,
	type NextjsCacheMemoryGuard,
} from "./nextjs-cache-guards.js";
import {
	DELETE_ENTRY_SCRIPT,
	GLOBAL_BYTES_KEY,
	GLOBAL_STALE_KEY,
	LOCK_SCRIPT,
	MARK_GLOBAL_STALE_SCRIPT,
	MARK_PROJECT_STALE_SCRIPT,
	PROJECTS_KEY,
	REVALIDATE_TAGS_SCRIPT,
	SET_ENTRY_SCRIPT,
	UNLOCK_SCRIPT,
	entryMember,
	entryTtlMs,
	lockKey,
	lockWindowKey,
	memberKey,
	nextjsCacheConfigError,
	staleKey,
	tagMember,
	type NextjsCacheLimits,
	runNextjsCacheScript,
} from "./nextjs-cache-scripts.js";

import type { Context } from "hono";

export const NEXTJS_CACHE_RESOURCE_TYPE = "nextjs-cache";
export const NEXTJS_CACHE_RESOURCE_NAME = "isr";
export const NEXTJS_CACHE_RUNTIME_ROUTE = `/runtime/:organizationId/:projectId/:deploymentId/${NEXTJS_CACHE_RESOURCE_TYPE}/:resourceId/:resourceName/*`;

const CACHE_TYPES = new Set(["cache", "fetch", "composable"]);
const SCOPE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface NextjsCacheScope {
	organizationId: string;
	projectId: string;
	deploymentId: string;
}

/** The Redis commands the cache uses; a test can pass a stub. */
export type NextjsCacheRedis = Pick<Redis, "eval" | "evalsha" | "mget">;

export type RejectionReason =
	| "size"
	| "quota"
	| "ceiling"
	| "tag_count"
	| "tag_length"
	| "locks"
	| "memory";

export type WriteResult =
	| { stored: true; projectBytes: number }
	| { stored: false; reason: RejectionReason; bytes: number };

/**
 * A tag write is never refused: when it cannot be stored, the project's
 * staleBefore marker is raised instead, so every entry written before it
 * reads as stale.
 */
export type TagWriteResult =
	| { stored: true; projectBytes: number }
	| {
			stored: false;
			degraded: "project-stale";
			reason: RejectionReason;
			bytes: number;
	  };

export interface TagRevalidation {
	tag: string;
	stale?: number;
	expire?: number;
}

export interface TagRecord {
	revalidatedAt: number;
	stale?: number;
	expire?: number;
}

export interface EntryRead {
	value: string | null;
	/** Entries with `lastModified < staleBefore` are stale (0: no marker). */
	staleBefore: number;
}

export interface TagsRead {
	tags: Record<string, TagRecord | null>;
	staleBefore: number;
}

function toNumber(value: unknown): number {
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function parseOutcome(raw: unknown) {
	const [outcome, reason, bytes, , projectBytes] = Array.isArray(raw)
		? (raw as unknown[])
		: [];
	return {
		outcome,
		reason: (typeof reason === "string" && reason
			? reason
			: "quota") as RejectionReason,
		bytes: toNumber(bytes),
		projectBytes: toNumber(projectBytes),
	};
}

function parseWriteResult(raw: unknown): WriteResult {
	const { outcome, reason, bytes, projectBytes } = parseOutcome(raw);
	return outcome === "stored"
		? { stored: true, projectBytes }
		: { stored: false, reason, bytes };
}

function parseTagRecord(raw: string | null): TagRecord | null {
	if (raw === null) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			parsed &&
			typeof parsed === "object" &&
			typeof (parsed as TagRecord).revalidatedAt === "number"
		) {
			return parsed as TagRecord;
		}
	} catch {
		// A malformed record reads as missing.
	}
	return null;
}

function staleBefore(...markers: (string | null | undefined)[]): number {
	return Math.max(0, ...markers.map((marker) => toNumber(marker ?? 0)));
}

export function createNextjsCacheStore(
	redis: NextjsCacheRedis,
	limits: NextjsCacheLimits,
) {
	const markStale = async (
		scope: NextjsCacheScope,
		at: number,
	): Promise<number> =>
		toNumber(
			await runNextjsCacheScript(
				redis,
				MARK_PROJECT_STALE_SCRIPT,
				2,
				GLOBAL_BYTES_KEY,
				PROJECTS_KEY,
				scope.projectId,
				at,
				limits.tagTtlMs,
				limits.entryOverheadBytes,
			),
		);

	return {
		async get(
			scope: NextjsCacheScope,
			cacheType: string,
			key: string,
		): Promise<EntryRead> {
			const [value, projectStale, globalStale] = await redis.mget(
				memberKey(
					scope.projectId,
					entryMember(scope.deploymentId, cacheType, key),
				),
				staleKey(scope.projectId),
				GLOBAL_STALE_KEY,
			);
			return {
				value: value ?? null,
				staleBefore: staleBefore(projectStale, globalStale),
			};
		},

		async set(
			scope: NextjsCacheScope,
			cacheType: string,
			key: string,
			value: string,
			revalidate: unknown,
		): Promise<WriteResult> {
			const valueBytes = Buffer.byteLength(value);
			if (valueBytes > limits.maxEntryBytes) {
				return { stored: false, reason: "size", bytes: valueBytes };
			}
			const member = entryMember(scope.deploymentId, cacheType, key);
			const raw = await runNextjsCacheScript(
				redis,
				SET_ENTRY_SCRIPT,
				3,
				GLOBAL_BYTES_KEY,
				PROJECTS_KEY,
				memberKey(scope.projectId, member),
				scope.projectId,
				scope.deploymentId,
				member,
				value,
				entryTtlMs(revalidate, limits),
				limits.maxEntryBytes,
				limits.projectQuotaBytes,
				limits.globalCeilingBytes,
				limits.entryOverheadBytes,
				limits.deploymentOverheadBytes,
				limits.purgeLimit,
				limits.evictLimit,
				limits.trimLimit,
				limits.pendingTtlMs,
				limits.maxPendingProjects,
			);
			return parseWriteResult(raw);
		},

		async delete(
			scope: NextjsCacheScope,
			cacheType: string,
			key: string,
		): Promise<void> {
			const member = entryMember(scope.deploymentId, cacheType, key);
			await runNextjsCacheScript(
				redis,
				DELETE_ENTRY_SCRIPT,
				3,
				GLOBAL_BYTES_KEY,
				PROJECTS_KEY,
				memberKey(scope.projectId, member),
				scope.projectId,
				scope.deploymentId,
				member,
			);
		},

		async getTags(scope: NextjsCacheScope, tags: string[]): Promise<TagsRead> {
			const unique = [...new Set(tags)];
			const values = await redis.mget(
				...unique.map((tag) => memberKey(scope.projectId, tagMember(tag))),
				staleKey(scope.projectId),
				GLOBAL_STALE_KEY,
			);
			return {
				tags: Object.fromEntries(
					unique.map((tag, index) => [
						tag,
						parseTagRecord(values[index] ?? null),
					]),
				),
				staleBefore: staleBefore(
					values[unique.length],
					values[unique.length + 1],
				),
			};
		},

		async revalidateTags(
			scope: NextjsCacheScope,
			revalidations: TagRevalidation[],
			now: number,
		): Promise<TagWriteResult> {
			const byTag = new Map(revalidations.map((entry) => [entry.tag, entry]));
			if (byTag.size === 0) {
				return { stored: true, projectBytes: 0 };
			}
			const tagArgs: string[] = [];
			const keys: string[] = [];
			for (const { tag, stale, expire } of byTag.values()) {
				const record: TagRecord = { revalidatedAt: now };
				if (stale !== undefined) {
					record.stale = stale;
				}
				if (expire !== undefined) {
					record.expire = expire;
				}
				const member = tagMember(tag);
				keys.push(memberKey(scope.projectId, member));
				tagArgs.push(member, JSON.stringify(record));
			}
			const raw = await runNextjsCacheScript(
				redis,
				REVALIDATE_TAGS_SCRIPT,
				2 + keys.length,
				GLOBAL_BYTES_KEY,
				PROJECTS_KEY,
				...keys,
				scope.projectId,
				scope.deploymentId,
				limits.tagTtlMs,
				limits.projectQuotaBytes,
				limits.globalCeilingBytes,
				limits.entryOverheadBytes,
				limits.maxTags,
				limits.purgeLimit,
				limits.evictLimit,
				now,
				limits.tagTtlMs,
				limits.trimLimit,
				...tagArgs,
			);
			const { outcome, reason, bytes, projectBytes } = parseOutcome(raw);
			return outcome === "stored"
				? { stored: true, projectBytes }
				: { stored: false, degraded: "project-stale", reason, bytes };
		},

		/** Raises the project's staleBefore marker to `at`; never refused. */
		markStale,

		async lock(
			scope: NextjsCacheScope,
			url: string,
			token: string,
		): Promise<"acquired" | "busy" | "rejected"> {
			const outcome = await runNextjsCacheScript(
				redis,
				LOCK_SCRIPT,
				2,
				lockKey(scope.projectId, scope.deploymentId, url),
				lockWindowKey(scope.projectId),
				limits.lockTtlMs,
				limits.maxLocksPerWindow,
				token,
			);
			return outcome === "acquired" || outcome === "busy"
				? outcome
				: "rejected";
		},

		/** Releases a lock early, only while it still holds the owner's token. */
		async unlock(
			scope: NextjsCacheScope,
			url: string,
			token: string,
		): Promise<boolean> {
			const released = await runNextjsCacheScript(
				redis,
				UNLOCK_SCRIPT,
				1,
				lockKey(scope.projectId, scope.deploymentId, url),
				token,
			);
			return Number(released) === 1;
		},
	};
}

export type NextjsCacheStore = ReturnType<typeof createNextjsCacheStore>;

/**
 * Raises the platform-wide staleBefore marker, so every entry of every
 * project written before `at` (Redis `TIME` when omitted, the clock every
 * other marker uses) reads as stale. The runtime off switch calls it when ISR
 * is re-enabled. The marker never moves backwards; returns its value.
 */
export async function markNextjsCacheGloballyStale(
	redis: Pick<Redis, "eval" | "evalsha">,
	at: number | undefined,
	limits: Pick<NextjsCacheLimits, "tagTtlMs">,
): Promise<number> {
	return toNumber(
		await runNextjsCacheScript(
			redis,
			MARK_GLOBAL_STALE_SCRIPT,
			1,
			GLOBAL_STALE_KEY,
			at ?? "",
			limits.tagTtlMs,
		),
	);
}

export type ScopeAccess = "read" | "write";

/**
 * Wraps the deployment check with a short memo of positive answers, used only
 * by the read actions. Writes always run the check, and a failed check drops
 * the memo, so a deleted project can never write again and can only read its
 * own entries until the memo runs out.
 */
export function createScopeVerifier(
	check: (scope: NextjsCacheScope) => Promise<boolean>,
	memoMs: number,
	now: () => number = Date.now,
	maxEntries = 10_000,
): (scope: NextjsCacheScope, access: ScopeAccess) => Promise<boolean> {
	const memo = new Map<string, number>();
	return async (scope, access) => {
		const key = `${scope.organizationId}/${scope.projectId}/${scope.deploymentId}`;
		if (access === "read") {
			const until = memo.get(key);
			if (until !== undefined && until > now()) {
				return true;
			}
		}
		const active = await check(scope);
		memo.delete(key);
		if (active && memoMs > 0) {
			if (memo.size >= maxEntries) {
				const oldest = memo.keys().next().value;
				if (oldest !== undefined) {
					memo.delete(oldest);
				}
			}
			memo.set(key, now() + memoMs);
		}
		return active;
	};
}

class OperationTimeoutError extends Error {
	public constructor() {
		super("Next.js cache operation timed out");
		this.name = "OperationTimeoutError";
	}
}

export async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new OperationTimeoutError()), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

type BodyResult =
	| { ok: true; body: Record<string, unknown> }
	| { ok: false; reason: "size" | "invalid"; bytes: number };

/**
 * Reads a JSON object body of at most `maxBytes`, refusing an oversized
 * Content-Length before reading and stopping a longer stream as soon as it
 * passes the bound, so an oversized entry is never buffered or parsed.
 */
export async function readBoundedJson(
	request: Request,
	maxBytes: number,
): Promise<BodyResult> {
	const declared = request.headers.get("Content-Length");
	if (declared !== null) {
		const length = Number(declared);
		if (!Number.isSafeInteger(length) || length < 0) {
			return { ok: false, reason: "invalid", bytes: 0 };
		}
		if (length > maxBytes) {
			await request.body?.cancel().catch(() => undefined);
			return { ok: false, reason: "size", bytes: length };
		}
	}
	if (!request.body) {
		return { ok: false, reason: "invalid", bytes: 0 };
	}
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return { ok: false, reason: "size", bytes: total };
		}
		chunks.push(value);
	}
	try {
		const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { ok: true, body: parsed as Record<string, unknown> };
		}
	} catch {
		// Falls through to the invalid answer.
	}
	return { ok: false, reason: "invalid", bytes: total };
}

const ACTION_OPERATIONS: Record<string, NextjsCacheOperation> = {
	get: "get",
	set: "set",
	delete: "delete",
	"tags/get": "tags_get",
	"tags/revalidate": "tags_revalidate",
	lock: "lock",
	unlock: "unlock",
};

const READ_ACTIONS = new Set(["get", "tags/get"]);
const LOCK_TOKEN_MAX_LENGTH = 64;

class InvalidInputError extends Error {}

function requireString(
	body: Record<string, unknown>,
	field: string,
	maxLength: number,
): string {
	const value = body[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new InvalidInputError(`${field} must be a non-empty string`);
	}
	if (value.length > maxLength) {
		throw new InvalidInputError(`${field} is too long`);
	}
	return value;
}

function requireCacheType(body: Record<string, unknown>): string {
	const cacheType = body.cacheType ?? "cache";
	if (typeof cacheType !== "string" || !CACHE_TYPES.has(cacheType)) {
		throw new InvalidInputError("cacheType must be cache, fetch or composable");
	}
	return cacheType;
}

function optionalTime(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new InvalidInputError(`${field} must be a non-negative number`);
	}
	return value;
}

/** Connects the cache's client; `pending` reports a connect in progress. */
export type NextjsCacheConnector = (() => Promise<void>) & {
	pending?: () => boolean;
};

export interface NextjsCacheRouteOptions {
	store: NextjsCacheStore;
	limits: NextjsCacheLimits;
	verifyScope: (
		scope: NextjsCacheScope,
		access: ScopeAccess,
	) => Promise<boolean>;
	now?: () => number;
	/** Awaited before the store is used, e.g. {@link connectOnFirstUse}. */
	connect?: NextjsCacheConnector;
	/** Process-wide breaker; one per handler by default. */
	breaker?: NextjsCacheCircuitBreaker;
	/** Real-memory valve for writes; none means writes are never refused. */
	memory?: NextjsCacheMemoryGuard;
	/**
	 * Emergency off switch, asked on every call (`NextjsCacheSwitch.disabled`):
	 * while it answers true, every call answers the fail-open shape without
	 * touching Postgres or Redis, so apps render.
	 */
	isDisabled?: () => boolean;
	/**
	 * While disabled: true once every stored entry already reads as stale
	 * (`NextjsCacheSwitch.revalidationsCovered`), so `tags/revalidate` can
	 * acknowledge without a write instead of failing the caller with a 503.
	 */
	revalidationCovered?: () => boolean;
}

function logRejection(
	scope: NextjsCacheScope,
	operation: NextjsCacheOperation,
	reason: RejectionReason,
	bytes: number,
	degraded?: "project-stale",
): void {
	logger.warn("nextjs_cache_rejected", {
		event: "nextjs_cache_rejected",
		projectId: scope.projectId,
		deploymentId: scope.deploymentId,
		operation,
		reason,
		bytes,
		...(degraded ? { degraded } : {}),
	});
}

/** The JSON a failed or skipped action answers: a miss, never data. */
function failOpenBody(action: string, error: string) {
	return {
		success: false,
		error,
		...(action === "get" ? { value: null } : {}),
		...(action === "tags/get" ? { tags: {} } : {}),
		...(action === "set" || action === "tags/revalidate"
			? { stored: false }
			: {}),
		...(action === "lock" ? { acquired: false } : {}),
		...(action === "unlock" ? { released: false } : {}),
	};
}

function parseRoute(c: Context) {
	const action = extractRuntimeAction(new URL(c.req.url).pathname);
	const operation = ACTION_OPERATIONS[action] as
		| NextjsCacheOperation
		| undefined;
	const scope: NextjsCacheScope = {
		organizationId: c.req.param("organizationId") ?? "",
		projectId: c.req.param("projectId") ?? "",
		deploymentId: c.req.param("deploymentId") ?? "",
	};
	const valid =
		operation !== undefined &&
		c.req.method === "POST" &&
		SCOPE_ID_PATTERN.test(scope.organizationId) &&
		SCOPE_ID_PATTERN.test(scope.projectId) &&
		SCOPE_ID_PATTERN.test(scope.deploymentId) &&
		c.req.param("resourceId") === scope.projectId &&
		c.req.param("resourceName") === NEXTJS_CACHE_RESOURCE_NAME;
	return valid ? { action, operation, scope } : undefined;
}

/**
 * Handler used when the cache must not start (see
 * {@link nextjsCacheConfigError}): every call answers a miss without Redis.
 */
export function createDisabledNextjsCacheHandler() {
	return async (c: Context): Promise<Response> => {
		const route = parseRoute(c);
		if (!route) {
			return c.json(
				{ success: false, error: "Unsupported runtime operation" },
				404,
			);
		}
		await c.req.raw.body?.cancel().catch(() => undefined);
		recordNextjsCacheOperation(route.operation, "disabled");
		return c.json(failOpenBody(route.action, "disabled"));
	};
}

/**
 * Handler for {@link NEXTJS_CACHE_RUNTIME_ROUTE}. Register it before the
 * generic runtime route so it owns the `nextjs-cache` resource type.
 */
export function createNextjsCacheRuntimeHandler(
	options: NextjsCacheRouteOptions,
) {
	const { store, limits, verifyScope } = options;
	const now = options.now ?? Date.now;
	const breaker = options.breaker ?? new NextjsCacheCircuitBreaker(limits);
	const maxBodyBytes = limits.maxEntryBytes * 2 + 64 * 1024;

	return async (c: Context): Promise<Response> => {
		const route = parseRoute(c);
		if (!route) {
			return c.json(
				{ success: false, error: "Unsupported runtime operation" },
				404,
			);
		}
		const { action, operation, scope } = route;
		const record = (outcome: NextjsCacheOutcome) =>
			recordNextjsCacheOperation(operation, outcome);

		if (options.isDisabled?.()) {
			await c.req.raw.body?.cancel().catch(() => undefined);
			record("disabled");
			if (action === "tags/revalidate" && options.revalidationCovered?.()) {
				// The global marker was raised after the cache went off and nothing
				// was written since, so this project's entries are all stale already:
				// the invalidation holds, the same contract as a project-stale degrade.
				return c.json({
					success: true,
					stored: false,
					degraded: "project-stale",
					reason: "disabled",
				});
			}
			return c.json(failOpenBody(action, "disabled"));
		}

		const body = await readBoundedJson(c.req.raw, maxBodyBytes).catch(
			(): BodyResult => ({ ok: false, reason: "invalid", bytes: 0 }),
		);
		if (!body.ok) {
			if (body.reason === "size") {
				record("rejected");
				logRejection(scope, operation, "size", body.bytes);
				return c.json({ success: false, stored: false, reason: "size" }, 413);
			}
			record("error");
			return c.json({ success: false, error: "Invalid JSON body" }, 400);
		}

		// An open breaker answers at once, before the scope check and Redis.
		const ticket = breaker.acquire();
		if (ticket === "open") {
			record("circuit_open");
			return c.json(failOpenBody(action, "circuit_open"));
		}
		const call: {
			phase: "scope" | "connect" | "redis";
			verdict: CircuitVerdict;
		} = { phase: "scope", verdict: undefined };
		try {
			return await withTimeout(
				(async () => {
					const access = READ_ACTIONS.has(action) ? "read" : "write";
					if (!(await verifyScope(scope, access))) {
						record("error");
						return c.json(
							{ success: false, error: "Deployment not found" },
							404,
						);
					}
					// While another request waits for the first connect, answer
					// without queueing behind it; a probe counts it as a failure. A
					// revalidation waits instead: refusing it fails the caller's request.
					if (options.connect?.pending?.() && action !== "tags/revalidate") {
						if (ticket === "probe") {
							call.verdict = "failure";
						}
						record("circuit_open");
						return c.json(failOpenBody(action, "connecting"));
					}
					call.phase = "connect";
					await options.connect?.();
					call.phase = "redis";
					const response = await runAction(
						c,
						action,
						operation,
						scope,
						body.body,
					);
					call.verdict = "success";
					return response;
				})(),
				limits.operationTimeoutMs,
			);
		} catch (error) {
			if (error instanceof InvalidInputError) {
				record("error");
				return c.json({ success: false, error: error.message }, 400);
			}
			if (call.phase === "connect" && error instanceof OperationTimeoutError) {
				// A connect that outlives the operation timeout opens the breaker
				// at once instead of making every request wait for it.
				breaker.trip();
			} else if (call.phase !== "scope") {
				call.verdict = "failure";
			}
			record("error");
			logger.warn("Next.js cache operation failed open", {
				projectId: scope.projectId,
				operation,
				error: error instanceof Error ? error.message : String(error),
			});
			return c.json(
				failOpenBody(
					action,
					error instanceof OperationTimeoutError ? "timeout" : "unavailable",
				),
			);
		} finally {
			const previous = breaker.state;
			breaker.settle(ticket, call.verdict);
			if (previous !== "open" && breaker.state === "open") {
				logger.warn("nextjs_cache_circuit_open", {
					event: "nextjs_cache_circuit_open",
					openMs: limits.circuitOpenMs,
				});
			}
		}
	};

	async function runAction(
		c: Context,
		action: string,
		operation: NextjsCacheOperation,
		scope: NextjsCacheScope,
		body: Record<string, unknown>,
	): Promise<Response> {
		const record = (outcome: NextjsCacheOutcome) =>
			recordNextjsCacheOperation(operation, outcome);

		const degrade = async (reason: RejectionReason, bytes: number) => {
			await store.markStale(scope, now());
			record("degraded");
			logRejection(scope, operation, reason, bytes, "project-stale");
			return c.json({
				success: true,
				stored: false,
				degraded: "project-stale",
				reason,
			});
		};

		switch (action) {
			case "get": {
				const result = await store.get(
					scope,
					requireCacheType(body),
					requireString(body, "key", limits.maxKeyLength),
				);
				record(result.value === null ? "miss" : "hit");
				return c.json({ success: true, ...result });
			}
			case "set": {
				const cacheType = requireCacheType(body);
				const key = requireString(body, "key", limits.maxKeyLength);
				if (typeof body.value !== "string") {
					throw new InvalidInputError("value must be a string");
				}
				const revalidate = body.revalidate;
				if (
					revalidate !== undefined &&
					revalidate !== null &&
					revalidate !== false &&
					typeof revalidate !== "number"
				) {
					throw new InvalidInputError("revalidate must be a number or false");
				}
				const result: WriteResult = (await options.memory?.writesRefused())
					? {
							stored: false,
							reason: "memory",
							bytes: Buffer.byteLength(body.value),
						}
					: await store.set(scope, cacheType, key, body.value, revalidate);
				if (!result.stored) {
					record("rejected");
					logRejection(scope, operation, result.reason, result.bytes);
					return c.json({
						success: true,
						stored: false,
						reason: result.reason,
					});
				}
				record("stored");
				return c.json({ success: true, stored: true });
			}
			case "delete": {
				await store.delete(
					scope,
					requireCacheType(body),
					requireString(body, "key", limits.maxKeyLength),
				);
				record("ok");
				return c.json({ success: true });
			}
			case "tags/get": {
				const tags = body.tags;
				if (
					!Array.isArray(tags) ||
					tags.length > limits.maxTagsPerRequest ||
					!tags.every(
						(tag) =>
							typeof tag === "string" &&
							tag.length > 0 &&
							tag.length <= limits.maxTagLength,
					)
				) {
					throw new InvalidInputError("tags must be a list of valid tags");
				}
				const result = await store.getTags(scope, tags as string[]);
				record("ok");
				return c.json({ success: true, ...result });
			}
			case "tags/revalidate": {
				const tags = body.tags;
				if (
					!Array.isArray(tags) ||
					tags.length === 0 ||
					tags.length > limits.maxTagsPerRequest
				) {
					throw new InvalidInputError("tags must be a non-empty list");
				}
				const revalidations: TagRevalidation[] = [];
				let tooLong = 0;
				for (const entry of tags as unknown[]) {
					const tag =
						typeof entry === "string"
							? entry
							: entry && typeof entry === "object"
								? (entry as Record<string, unknown>).tag
								: undefined;
					if (typeof tag !== "string" || tag.length === 0) {
						throw new InvalidInputError("each tag must be a non-empty string");
					}
					if (tag.length > limits.maxTagLength) {
						tooLong = Math.max(tooLong, tag.length);
						continue;
					}
					const fields =
						typeof entry === "object" && entry
							? (entry as Record<string, unknown>)
							: {};
					revalidations.push({
						tag,
						stale: optionalTime(fields.stale, "stale"),
						expire: optionalTime(fields.expire, "expire"),
					});
				}
				if (tooLong > 0) {
					return await degrade("tag_length", tooLong);
				}
				if (await options.memory?.writesRefused()) {
					return await degrade("memory", 0);
				}
				const result = await store.revalidateTags(scope, revalidations, now());
				if (!result.stored) {
					record("degraded");
					logRejection(
						scope,
						operation,
						result.reason,
						result.bytes,
						result.degraded,
					);
					return c.json({
						success: true,
						stored: false,
						degraded: result.degraded,
						reason: result.reason,
					});
				}
				record("stored");
				return c.json({ success: true, stored: true });
			}
			case "lock": {
				// The owner token lets the holder, and only the holder, release
				// the lock once its revalidation finishes.
				const token = randomUUID();
				const outcome = await store.lock(
					scope,
					requireString(body, "url", limits.maxKeyLength),
					token,
				);
				if (outcome === "rejected") {
					record("rejected");
					logRejection(scope, operation, "locks", 0);
				} else {
					record(outcome);
				}
				return c.json({
					success: true,
					acquired: outcome === "acquired",
					...(outcome === "acquired" ? { token } : {}),
					...(outcome === "rejected" ? { reason: "locks" } : {}),
				});
			}
			case "unlock": {
				const released = await store.unlock(
					scope,
					requireString(body, "url", limits.maxKeyLength),
					requireString(body, "token", LOCK_TOKEN_MAX_LENGTH),
				);
				record(released ? "ok" : "miss");
				return c.json({ success: true, released });
			}
			default:
				throw new InvalidInputError("Unsupported action");
		}
	}
}

export interface NextjsCacheConnection {
	host: string;
	port: number;
	password?: string;
}

function connectionFromEnv(): NextjsCacheConnection {
	return {
		host: process.env.REDIS_HOST || "localhost",
		port: Number(process.env.REDIS_PORT) || 6380,
		password: process.env.REDIS_PASSWORD,
	};
}

/**
 * The ISR cache's own client on its logical database: it never queues
 * commands while disconnected (`enableOfflineQueue: false`), gives up on a
 * slow command quickly (`commandTimeout`) and retries a command at most once
 * across a reconnect (`maxRetriesPerRequest: 1`), so a Redis outage turns
 * into fast misses instead of piling up requests. It stays unconnected until
 * {@link connectOnFirstUse} sees the first ISR request. Refuses DB 0.
 */
export function createNextjsCacheRedis(
	limits: NextjsCacheLimits,
	connection: NextjsCacheConnection = connectionFromEnv(),
): Redis {
	const configError = nextjsCacheConfigError(limits);
	if (configError) {
		throw new Error(configError);
	}
	const client = new Redis({
		...connection,
		db: limits.redisDb,
		enableOfflineQueue: false,
		maxRetriesPerRequest: 1,
		commandTimeout: limits.commandTimeoutMs,
		lazyConnect: true,
	});
	client.on("error", (error: unknown) =>
		logger.warn("Next.js cache Redis error", {
			error: error instanceof Error ? error.message : String(error),
		}),
	);
	return client;
}

/**
 * Connects a lazy client on the first cache request, so a broker that serves
 * no `isr` deployment never opens it. `prepare` runs once after the first
 * connect, before any command, e.g. to recompute a global counter that a
 * fresh or flushed database lacks. Callers bound the wait with the operation
 * timeout; a failed connect is left to the client's retry strategy and the
 * commands that follow fail open. `pending()` is true while that first
 * connect runs, so other requests can answer at once instead of waiting.
 */
export function connectOnFirstUse(
	client: Pick<Redis, "status" | "connect">,
	prepare?: () => Promise<unknown>,
): NextjsCacheConnector {
	let connecting: Promise<void> | undefined;
	let pending = false;
	const connect = () => {
		if (client.status === "wait") {
			pending = true;
			connecting = client
				.connect()
				.then(() => prepare?.())
				.then(() => undefined)
				.catch((error: unknown) => {
					logger.warn("Next.js cache Redis connect failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => {
					pending = false;
				});
		}
		return connecting ?? Promise.resolve();
	};
	return Object.assign(connect, { pending: () => pending });
}
