import { createHmac, randomBytes, randomUUID } from "node:crypto";

import { getSWRCache, invalidateSWRCache } from "@meetploy/cache";
import {
	db,
	project,
	sql,
	webAnalyticsEvent,
	webAnalyticsSession,
	webAnalyticsSite,
	withStatementTimeout,
	analyticsWebLink,
} from "@meetploy/db";
import { requestLogsOffSql } from "@meetploy/db/anonymous-rows";
import { logger } from "@meetploy/logger";
import {
	isBrowserUserAgent,
	isWebAnalyticsSiteToken,
	resolveLogRetentionDays,
	WEB_ANALYTICS_SESSION_IDLE_MS,
} from "@meetploy/shared";

import { recordAnalyticsWebLink } from "./analytics-identity.js";
import { assertAnalyticsAllowed } from "./analytics-request-logs.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Yesterday's salt outlives midnight just long enough to continue sessions. */
export const WEB_ANALYTICS_SALT_GRACE_MS =
	WEB_ANALYTICS_SESSION_IDLE_MS + 5 * 60 * 1000;
/** Retries of one event are deduplicated for this long in Redis. */
const DEDUP_TTL_MS = DAY_MS;
const MAX_PATH_LENGTH = 256;
const MAX_PATH_SEGMENTS = 16;

export interface WebAnalyticsSiteConfig {
	enabled: boolean;
	autoInject: boolean;
	siteToken: string;
	retentionDays: number;
}

/** Minimal Redis surface; ioredis satisfies it. */
export interface WebAnalyticsStore {
	eval: (
		script: string,
		numKeys: number,
		...args: (string | number)[]
	) => Promise<unknown>;
	get: (key: string) => Promise<string | null>;
	set: (
		key: string,
		value: string,
		mode: "PXAT",
		unixTimeMilliseconds: number,
	) => Promise<unknown>;
}

export function createWebAnalyticsSiteToken(): string {
	return `wa_${randomBytes(24).toString("base64url")}`;
}

export function webAnalyticsSiteCacheKey(projectId: string): string {
	return `web-analytics-site:${projectId}`;
}

function isUndefinedTable(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 10 && current; depth++) {
		if ((current as { code?: unknown }).code === "42P01") {
			return true;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

async function loadSiteConfig(
	projectId: string,
): Promise<WebAnalyticsSiteConfig | null> {
	try {
		const site = await db.query.webAnalyticsSite.findFirst({
			where: { projectId },
			columns: { enabled: true, autoInject: true, siteToken: true },
			with: {
				project: {
					columns: { id: true },
					with: {
						organization: { columns: { plan: true, logRetentionDays: true } },
					},
				},
			},
		});
		if (!site?.project) {
			return null;
		}
		return {
			enabled: site.enabled,
			autoInject: site.autoInject,
			siteToken: site.siteToken,
			retentionDays: resolveLogRetentionDays(
				site.project.organization?.plan,
				site.project.organization?.logRetentionDays,
			),
		};
	} catch (error) {
		// During a rollout the new code can run before the additive migration:
		// the feature stays off rather than failing every request.
		if (isUndefinedTable(error)) {
			return null;
		}
		throw error;
	}
}

/**
 * Enabled site configuration, cached briefly and invalidated by the API when
 * settings change. Disabled or unknown sites resolve to null.
 */
export async function getWebAnalyticsSite(
	projectId: string,
): Promise<WebAnalyticsSiteConfig | null> {
	const config = await getSWRCache(
		webAnalyticsSiteCacheKey(projectId),
		() => loadSiteConfig(projectId),
		{ freshSeconds: 10, staleSeconds: 20, staleIfErrorSeconds: 300 },
	);
	return config?.enabled ? config : null;
}

export async function saveWebAnalyticsSite(
	projectId: string,
	input: { enabled: boolean; autoInject: boolean },
) {
	const [row] = await db.transaction(async (tx) => {
		if (input.enabled) {
			await assertAnalyticsAllowed(tx, projectId, "web");
		}
		return await tx
			.insert(webAnalyticsSite)
			.values({
				projectId,
				enabled: input.enabled,
				autoInject: input.autoInject,
				siteToken: createWebAnalyticsSiteToken(),
			})
			.onConflictDoUpdate({
				target: webAnalyticsSite.projectId,
				set: {
					enabled: input.enabled,
					autoInject: input.autoInject,
					updatedAt: new Date(),
				},
			})
			.returning();
	});
	await invalidateSWRCache(webAnalyticsSiteCacheKey(projectId));
	return row;
}

/**
 * Disable collection, rotate the site token (so cached pages stop
 * publishing) and purge stored data in one transaction. Ingestion holds a
 * share lock on the site row, so no in-flight event lands after the purge.
 */
export async function deleteWebAnalyticsData(projectId: string) {
	await withStatementTimeout(60_000, async (tx) => {
		await tx
			.update(webAnalyticsSite)
			.set({
				enabled: false,
				siteToken: createWebAnalyticsSiteToken(),
				updatedAt: new Date(),
			})
			.where(sql`${webAnalyticsSite.projectId} = ${projectId}`);
		await tx
			.delete(webAnalyticsEvent)
			.where(sql`${webAnalyticsEvent.projectId} = ${projectId}`);
		await tx
			.delete(webAnalyticsSession)
			.where(sql`${webAnalyticsSession.projectId} = ${projectId}`);
		await tx
			.delete(analyticsWebLink)
			.where(sql`${analyticsWebLink.projectId} = ${projectId}`);
	});
	await invalidateSWRCache(webAnalyticsSiteCacheKey(projectId));
}

const SENSITIVE_SEGMENT = [
	// UUIDs and long hexadecimal identifiers.
	/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i,
	/^[0-9a-f]{16,}$/i,
	// Long numeric ids (order numbers, phone numbers, account numbers).
	/^\d{6,}$/,
];

function sanitizeSegment(segment: string): string {
	let decoded: string;
	try {
		decoded = decodeURIComponent(segment);
	} catch {
		return ":id";
	}
	if (decoded.includes("@")) {
		return ":redacted";
	}
	if (SENSITIVE_SEGMENT.some((pattern) => pattern.test(decoded))) {
		return ":id";
	}
	// Tokens: long mixed letter/digit strings such as reset or invite codes.
	if (
		decoded.length >= 20 &&
		/^[A-Za-z0-9_.~=-]+$/.test(decoded) &&
		/\d/.test(decoded) &&
		/[A-Za-z]/.test(decoded)
	) {
		return ":token";
	}
	return segment;
}

/**
 * Reduce a client-reported location to a bounded pathname. Query strings and
 * fragments are never kept, and segments that look like identifiers, emails
 * or secrets are replaced with placeholders.
 */
export function sanitizeWebAnalyticsPath(raw: unknown): string | null {
	if (typeof raw !== "string" || !raw.startsWith("/") || raw.length > 2048) {
		return null;
	}
	const pathname = raw.split(/[?#;]/, 1)[0] ?? "/";
	if (/[\s\\]/.test(pathname)) {
		return null;
	}
	for (let i = 0; i < pathname.length; i++) {
		const code = pathname.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) {
			return null;
		}
	}
	const segments = pathname.split("/").slice(1);
	const kept = segments.slice(0, MAX_PATH_SEGMENTS).map(sanitizeSegment);
	let path = `/${kept.join("/")}`;
	if (segments.length > MAX_PATH_SEGMENTS) {
		path += "/…";
	}
	return path.length > MAX_PATH_LENGTH
		? `${path.slice(0, MAX_PATH_LENGTH - 1)}…`
		: path;
}

/** A referring hostname, or null for direct, internal or invalid referrers. */
export function sanitizeWebAnalyticsReferrer(
	raw: unknown,
	siteHost: string,
): string | null {
	if (typeof raw !== "string" || !raw || raw.length > 253) {
		return null;
	}
	const host = raw.toLowerCase().replace(/\.$/, "");
	if (
		!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(
			host,
		) ||
		host === siteHost.toLowerCase()
	) {
		return null;
	}
	return host;
}

export function classifyWebAnalyticsUserAgent(userAgent: string): {
	device: "desktop" | "mobile" | "tablet";
	browser: string;
} {
	const device = /ipad|tablet|kindle|silk|playbook/i.test(userAgent)
		? "tablet"
		: /mobi|iphone|ipod|android|phone/i.test(userAgent)
			? "mobile"
			: "desktop";
	const browser = /edg(e|a|ios)?\//i.test(userAgent)
		? "Edge"
		: /opr\/|opera/i.test(userAgent)
			? "Opera"
			: /samsungbrowser/i.test(userAgent)
				? "Samsung Internet"
				: /firefox|fxios/i.test(userAgent)
					? "Firefox"
					: /chrome|crios|chromium/i.test(userAgent)
						? "Chrome"
						: /safari/i.test(userAgent)
							? "Safari"
							: "Other";
	return { device, browser };
}

export interface WebAnalyticsBeaconInput {
	projectId: string;
	deploymentId: string;
	host: string;
	clientIp: string;
	userAgent: string;
	beacon: unknown;
	now?: Date;
}

export type WebAnalyticsOutcome =
	| "accepted"
	| "duplicate"
	| "disabled"
	| "filtered"
	| "invalid"
	| "rate_limited";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Returns the existing salt, or stores the candidate until its absolute expiry.
const SALT_SCRIPT =
	"local v=redis.call('GET',KEYS[1]) if v then return v end redis.call('SET',KEYS[1],ARGV[1],'PXAT',ARGV[2]) return ARGV[1]";
// Session values are "<sessionId>|<idle deadline>|<first event time>".
// KEYS: own, previous-day and next-day session keys, then the previous- and
// next-day salt keys. ARGV: new id, deadline, event time, idle ms, and the
// neighbor salts the hashes were computed from ("-" = not consulted, "" =
// missing). If a neighbor salt appeared or changed since that snapshot the
// script writes nothing and asks for a retry, so two events either side of
// midnight always see each other's session whatever order they run in.
const SESSION_SCRIPT = [
	"local now=tonumber(ARGV[3]) local idle=tonumber(ARGV[4])",
	"for j=1,2 do local snap=ARGV[4+j] if snap~='-' and (redis.call('GET',KEYS[3+j]) or '')~=snap then return {'',-1} end end",
	"local function parse(k) local v=redis.call('GET',k) if not v then return nil end local a,b,c=string.match(v,'^([^|]+)|(%d+)|(%d+)$') if not a then return nil end return a,tonumber(b),tonumber(c) end",
	"local function live(k) local s,d,f=parse(k) if s and d>now and f-idle<now then return s end return nil end",
	"local function keep(k,s) local o,d,f=parse(k) local dl=tonumber(ARGV[2]) local fs=now if o==s then dl=math.max(d,dl) fs=math.min(f,now) end redis.call('SET',k,s..'|'..string.format('%d',dl)..'|'..string.format('%d',fs),'PXAT',string.format('%d',dl)) end",
	"local s=live(KEYS[1]) if s then keep(KEYS[1],s) return {s,0} end",
	"for j=2,3 do if KEYS[j]~=KEYS[1] then s=live(KEYS[j]) if s then keep(KEYS[1],s) keep(KEYS[j],s) return {s,0} end end end",
	"keep(KEYS[1],ARGV[1]) return {ARGV[1],1}",
].join(" ");
const RATE_SCRIPT =
	"local n=redis.call('INCR',KEYS[1]) if n==1 then redis.call('PEXPIREAT',KEYS[1],ARGV[1]) end return n";

function utcDay(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

function startOfUtcDay(time: number): number {
	return Math.floor(time / DAY_MS) * DAY_MS;
}

function visitorHash(
	salt: string,
	projectId: string,
	clientIp: string,
	userAgent: string,
): string {
	return createHmac("sha256", salt)
		.update(`${projectId}\n${clientIp}\n${userAgent}`)
		.digest("base64url")
		.slice(0, 32);
}

function rateLimits() {
	const site = Number(process.env.WEB_ANALYTICS_SITE_EVENTS_PER_MINUTE);
	const visitor = Number(process.env.WEB_ANALYTICS_VISITOR_EVENTS_PER_MINUTE);
	return {
		site: Number.isInteger(site) && site > 0 ? site : 6000,
		visitor: Number.isInteger(visitor) && visitor > 0 ? visitor : 60,
	};
}

/**
 * Daily site-scoped visitor identity. Today's salt is created on demand and
 * expires at an absolute time after midnight. Near midnight the adjacent
 * day's salt is only ever read (never created or recreated) so a session that
 * crosses midnight continues, in whichever order the two sides arrive.
 */
export async function resolveWebAnalyticsIdentity(
	store: WebAnalyticsStore,
	input: {
		projectId: string;
		clientIp: string;
		userAgent: string;
		now: number;
	},
): Promise<{
	visitorHash: string;
	sessionId: string;
	newSession: boolean;
}> {
	const { projectId, clientIp, userAgent, now } = input;
	const prefix = `wa:{${projectId}}`;
	const dayStart = startOfUtcDay(now);
	const saltKey = (day: number) => `${prefix}:salt:${utcDay(day)}`;
	const salt = await store.eval(
		SALT_SCRIPT,
		1,
		saltKey(now),
		randomBytes(32).toString("base64url"),
		dayStart + DAY_MS + WEB_ANALYTICS_SALT_GRACE_MS,
	);
	if (typeof salt !== "string") {
		throw new Error("Web analytics salt unavailable");
	}
	const hash = visitorHash(salt, projectId, clientIp, userAgent);
	const neighbors = [
		{
			key: saltKey(dayStart - 1),
			consult: now - dayStart < WEB_ANALYTICS_SALT_GRACE_MS,
		},
		{
			key: saltKey(dayStart + DAY_MS),
			consult: dayStart + DAY_MS - now <= WEB_ANALYTICS_SALT_GRACE_MS,
		},
	];
	for (let attempt = 0; attempt < 5; attempt++) {
		const snapshots = await Promise.all(
			neighbors.map(async (neighbor) =>
				neighbor.consult ? ((await store.get(neighbor.key)) ?? "") : "-",
			),
		);
		const sessionKeys = snapshots.map(
			(snapshot) =>
				`${prefix}:session:${
					snapshot && snapshot !== "-"
						? visitorHash(snapshot, projectId, clientIp, userAgent)
						: hash
				}`,
		);
		const session = await store.eval(
			SESSION_SCRIPT,
			5,
			`${prefix}:session:${hash}`,
			...sessionKeys,
			...neighbors.map((neighbor) => neighbor.key),
			randomUUID(),
			now + WEB_ANALYTICS_SESSION_IDLE_MS,
			now,
			WEB_ANALYTICS_SESSION_IDLE_MS,
			...snapshots,
		);
		if (
			!Array.isArray(session) ||
			typeof session[0] !== "string" ||
			typeof session[1] !== "number"
		) {
			throw new Error("Web analytics session unavailable");
		}
		if (session[1] !== -1) {
			return {
				visitorHash: hash,
				sessionId: session[0],
				newSession: session[1] === 1,
			};
		}
	}
	throw new Error("Web analytics session contended");
}

async function admit(
	store: WebAnalyticsStore,
	key: string,
	limit: number,
	now: number,
): Promise<boolean> {
	const minute = Math.floor(now / 60_000);
	const count = await store.eval(
		RATE_SCRIPT,
		1,
		`${key}:${String(minute)}`,
		(minute + 2) * 60_000,
	);
	return typeof count === "number" && count <= limit;
}

function parseBeacon(beacon: unknown) {
	if (typeof beacon !== "object" || beacon === null || Array.isArray(beacon)) {
		return null;
	}
	const value = beacon as Record<string, unknown>;
	if (
		value.v !== 1 ||
		!isWebAnalyticsSiteToken(value.site) ||
		typeof value.id !== "string" ||
		!UUID_PATTERN.test(value.id) ||
		(value.ref !== undefined && typeof value.ref !== "string") ||
		!["load", "spa", "bfcache", "context"].includes(value.nav as string) ||
		(value.contextId !== undefined &&
			(typeof value.contextId !== "string" ||
				!UUID_PATTERN.test(value.contextId)))
	) {
		return null;
	}
	return {
		site: value.site,
		id: value.id.toLowerCase(),
		nav: value.nav,
		contextId:
			typeof value.contextId === "string" ? value.contextId : undefined,
		path: value.path,
		ref: value.ref,
	};
}

/**
 * Record one browser pageview beacon. The project, deployment, host, client
 * IP and user agent come from the trusted handler, never from the beacon.
 * Raw IPs and user agents are used only in memory and never stored.
 */
/** Correlation is optional: a failed link never fails a committed pageview. */
async function linkWebContext(
	projectId: string,
	beacon: { id: string; contextId?: string },
	now: number,
): Promise<void> {
	if (!beacon.contextId) {
		return;
	}
	try {
		await recordAnalyticsWebLink(
			projectId,
			beacon.id,
			beacon.contextId,
			new Date(now),
		);
	} catch (error) {
		logger.warn("Failed to link Web Analytics pageview context", {
			projectId,
			err: error,
		});
	}
}
export async function ingestWebAnalyticsBeacon(
	store: WebAnalyticsStore,
	input: WebAnalyticsBeaconInput,
	loadSite: (
		projectId: string,
	) => Promise<WebAnalyticsSiteConfig | null> = getWebAnalyticsSite,
): Promise<WebAnalyticsOutcome> {
	const beacon = parseBeacon(input.beacon);
	const path = beacon ? sanitizeWebAnalyticsPath(beacon.path) : null;
	if (!beacon || !path || !input.clientIp) {
		return "invalid";
	}
	const site = await loadSite(input.projectId);
	if (!site) {
		return "disabled";
	}
	if (site.siteToken !== beacon.site) {
		return "invalid";
	}
	if (input.userAgent.length > 1024 || !isBrowserUserAgent(input.userAgent)) {
		return "filtered";
	}
	const now = (input.now ?? new Date()).getTime();
	const limits = rateLimits();
	if (!(await admit(store, `wa:{${input.projectId}}:rate`, limits.site, now))) {
		return "rate_limited";
	}
	if (beacon.nav === "context") {
		if (!beacon.contextId) {
			return "invalid";
		}
		await linkWebContext(input.projectId, beacon, now);
		return "accepted";
	}
	// Only committed events are remembered here; the database's unique key
	// is the authority, so an uncommitted attempt is never acknowledged.
	const committedKey = `wa:{${input.projectId}}:event:${beacon.id}`;
	if (await store.get(committedKey)) {
		await linkWebContext(input.projectId, beacon, now);
		return "duplicate";
	}
	{
		const { device, browser } = classifyWebAnalyticsUserAgent(input.userAgent);
		const referrerHost = sanitizeWebAnalyticsReferrer(beacon.ref, input.host);
		const occurredAt = new Date(now);
		const expiresAt = new Date(now + site.retentionDays * DAY_MS);
		const inserted = await db.transaction(async (tx) => {
			// The cached config is only a fast path: the site row is the
			// authority, and its share lock orders this write before any
			// concurrent disable or purge.
			const authoritative = await tx.execute(sql`
				select 1 from ${webAnalyticsSite}
				where project_id = ${input.projectId} and enabled
					and site_token = ${beacon.site}
					and not ${requestLogsOffSql(input.projectId)}
				for share`);
			if (authoritative.rows.length === 0) {
				return "disabled" as const;
			}
			// Serialize deliveries of this one event and consult the stored
			// events before touching any session state: a replay whose Redis
			// marker was lost (or a concurrent duplicate, which waits here for
			// the first to commit) must not extend or join a session.
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended(${`${input.projectId}:${beacon.id}`}, 0))`,
			);
			const existing = await tx.execute(sql`
				select 1 from ${webAnalyticsEvent}
				where project_id = ${input.projectId} and event_id = ${beacon.id}`);
			if (existing.rows.length > 0) {
				return "duplicate" as const;
			}
			const identity = await resolveWebAnalyticsIdentity(store, {
				projectId: input.projectId,
				clientIp: input.clientIp,
				userAgent: input.userAgent,
				now,
			});
			if (
				!(await admit(
					store,
					`wa:{${input.projectId}}:visitor:${identity.visitorHash}`,
					limits.visitor,
					now,
				))
			) {
				return "rate_limited" as const;
			}
			const rows = await tx
				.insert(webAnalyticsEvent)
				.values({
					projectId: input.projectId,
					eventId: beacon.id,
					deploymentId: input.deploymentId,
					occurredAt,
					visitorHash: identity.visitorHash,
					sessionId: identity.sessionId,
					path,
					referrerHost,
					device,
					browser,
					expiresAt,
				})
				.onConflictDoNothing()
				.returning({ eventId: webAnalyticsEvent.eventId });
			if (rows.length === 0) {
				return "duplicate" as const;
			}
			// Only a newly stored event advances its session, so retried or
			// replayed events never inflate pageviews or extend a session.
			await tx
				.insert(webAnalyticsSession)
				.values({
					projectId: input.projectId,
					sessionId: identity.sessionId,
					startedAt: occurredAt,
					lastSeenAt: occurredAt,
					pageviews: 1,
					entryPath: path,
					exitPath: path,
					referrerHost,
					device,
					browser,
					expiresAt,
				})
				.onConflictDoUpdate({
					target: [
						webAnalyticsSession.projectId,
						webAnalyticsSession.sessionId,
					],
					// Concurrent events can commit out of order: the earliest event
					// defines the start (and so the cohort), the latest the exit.
					set: {
						pageviews: sql`${webAnalyticsSession.pageviews} + 1`,
						startedAt: sql`least(${webAnalyticsSession.startedAt}, excluded.started_at)`,
						entryPath: sql`case when excluded.started_at < ${webAnalyticsSession.startedAt} then excluded.entry_path else ${webAnalyticsSession.entryPath} end`,
						referrerHost: sql`case when excluded.started_at < ${webAnalyticsSession.startedAt} then excluded.referrer_host else ${webAnalyticsSession.referrerHost} end`,
						lastSeenAt: sql`greatest(${webAnalyticsSession.lastSeenAt}, excluded.last_seen_at)`,
						exitPath: sql`case when excluded.last_seen_at >= ${webAnalyticsSession.lastSeenAt} then excluded.exit_path else ${webAnalyticsSession.exitPath} end`,
						expiresAt: sql`greatest(${webAnalyticsSession.expiresAt}, excluded.expires_at)`,
					},
				});
			return "accepted" as const;
		});
		if (inserted === "accepted" || inserted === "duplicate") {
			await linkWebContext(input.projectId, beacon, now);
			await store.set(committedKey, "1", "PXAT", now + DEDUP_TTL_MS);
		}
		return inserted;
	}
}

export async function cleanupExpiredWebAnalytics(
	limit = 2000,
	now = new Date(),
): Promise<number> {
	const bounded = Math.max(1, Math.min(10_000, Math.floor(limit)));
	const cutoff = now.toISOString();
	return await withStatementTimeout(5000, async (tx) => {
		const events = await tx.execute(
			sql`DELETE FROM ${webAnalyticsEvent} WHERE ctid IN (SELECT ctid FROM ${webAnalyticsEvent} WHERE expires_at <= ${cutoff}::timestamp ORDER BY expires_at LIMIT ${bounded} FOR UPDATE SKIP LOCKED)`,
		);
		const sessions = await tx.execute(
			sql`DELETE FROM ${webAnalyticsSession} WHERE ctid IN (SELECT ctid FROM ${webAnalyticsSession} WHERE expires_at <= ${cutoff}::timestamp ORDER BY expires_at LIMIT ${bounded} FOR UPDATE SKIP LOCKED)`,
		);
		return (events.rowCount ?? 0) + (sessions.rowCount ?? 0);
	});
}

/**
 * Delete rows older than the organizations' current retention window, in one
 * bounded batch per table. Rows keep the expiry they were collected with, so
 * this is what applies a shortened retention (downgrade or override) to data
 * that already exists. Sessions go with the cohort: by their start time.
 */
export async function cleanupWebAnalyticsBeyondRetention(
	organizationIds: readonly string[],
	cutoff: Date,
	limit = 2000,
): Promise<number> {
	if (organizationIds.length === 0) {
		return 0;
	}
	const bounded = Math.max(1, Math.min(10_000, Math.floor(limit)));
	const before = cutoff.toISOString();
	const organizations = sql`ARRAY[${sql.join(
		organizationIds.map((id) => sql`${id}`),
		sql`, `,
	)}]::text[]`;
	return await withStatementTimeout(30_000, async (tx) => {
		const events = await tx.execute(sql`
			delete from ${webAnalyticsEvent} where ctid = any(array(
				select e.ctid from ${project} p
				cross join lateral (
					select ctid from ${webAnalyticsEvent}
					where project_id = p.id and occurred_at < ${before}::timestamp
					order by occurred_at limit ${bounded}
				) e
				where p.organization_id = any(${organizations})
				limit ${bounded}
			))`);
		const sessions = await tx.execute(sql`
			delete from ${webAnalyticsSession} where ctid = any(array(
				select s.ctid from ${project} p
				cross join lateral (
					select ctid from ${webAnalyticsSession}
					where project_id = p.id and started_at < ${before}::timestamp
					order by started_at limit ${bounded}
				) s
				where p.organization_id = any(${organizations})
				limit ${bounded}
			))`);
		return (events.rowCount ?? 0) + (sessions.rowCount ?? 0);
	});
}

export interface WebAnalyticsRange {
	from: Date;
	to: Date;
	bucket: "hour" | "day";
	/**
	 * The organization's current retention cutoff: older rows are hidden even
	 * if they have not been cleaned up yet or were collected under a longer one.
	 */
	notBefore: Date;
}

export interface WebAnalyticsSummary {
	pageviews: number;
	visitors: number;
	sessions: number;
	bounces: number;
	bounceRate: number | null;
	pagesPerSession: number | null;
	avgSessionDurationMs: number | null;
	series: {
		start: string;
		pageviews: number;
		visitors: number;
		sessions: number;
	}[];
}

/**
 * Exact totals for `[from, to)`:
 * - visitors: distinct daily visitor hashes with a pageview in the range,
 *   wherever their first pageview of the day fell;
 * - sessions, bounces, duration: the cohort of sessions that started in the
 *   range, counting all of their pageviews (also those after `to`).
 */
export async function webAnalyticsSummary(
	projectId: string,
	range: WebAnalyticsRange,
): Promise<WebAnalyticsSummary> {
	const from = range.from.toISOString();
	const to = range.to.toISOString();
	const now = new Date().toISOString();
	const notBefore = range.notBefore.toISOString();
	const bucket = sql.raw(range.bucket === "hour" ? "'hour'" : "'day'");
	return await withStatementTimeout(10_000, async (tx) => {
		const totals = await tx.execute<{
			pageviews: number;
			visitors: number;
		}>(sql`
			select count(*)::int as pageviews,
				count(distinct visitor_hash)::int as visitors
			from ${webAnalyticsEvent}
			where project_id = ${projectId}
				and occurred_at >= ${from}::timestamp and occurred_at < ${to}::timestamp
				and occurred_at >= ${notBefore}::timestamp
				and expires_at > ${now}::timestamp`);
		const cohort = await tx.execute<{
			sessions: number;
			bounces: number;
			pageviews: number;
			duration: number | null;
		}>(sql`
			select count(*)::int as sessions,
				(count(*) filter (where pageviews = 1))::int as bounces,
				coalesce(sum(pageviews), 0)::int as pageviews,
				(avg(extract(epoch from (last_seen_at - started_at))) * 1000)::float8 as duration
			from ${webAnalyticsSession}
			where project_id = ${projectId}
				and started_at >= ${from}::timestamp and started_at < ${to}::timestamp
				and started_at >= ${notBefore}::timestamp
				and expires_at > ${now}::timestamp`);
		const eventSeries = await tx.execute<{
			start: number;
			pageviews: number;
			visitors: number;
		}>(sql`
			select (extract(epoch from date_trunc(${bucket}, occurred_at)) * 1000)::float8 as start,
				count(*)::int as pageviews,
				count(distinct visitor_hash)::int as visitors
			from ${webAnalyticsEvent}
			where project_id = ${projectId}
				and occurred_at >= ${from}::timestamp and occurred_at < ${to}::timestamp
				and occurred_at >= ${notBefore}::timestamp
				and expires_at > ${now}::timestamp
			group by 1`);
		const sessionSeries = await tx.execute<{ start: number; sessions: number }>(
			sql`
			select (extract(epoch from date_trunc(${bucket}, started_at)) * 1000)::float8 as start,
				count(*)::int as sessions
			from ${webAnalyticsSession}
			where project_id = ${projectId}
				and started_at >= ${from}::timestamp and started_at < ${to}::timestamp
				and started_at >= ${notBefore}::timestamp
				and expires_at > ${now}::timestamp
			group by 1`,
		);
		const step = range.bucket === "hour" ? 3600_000 : DAY_MS;
		const first = Math.floor(range.from.getTime() / step) * step;
		const points = new Map<
			number,
			{ pageviews: number; visitors: number; sessions: number }
		>();
		for (let t = first; t < range.to.getTime(); t += step) {
			points.set(t, { pageviews: 0, visitors: 0, sessions: 0 });
		}
		for (const row of eventSeries.rows) {
			const point = points.get(Number(row.start));
			if (point) {
				point.pageviews = row.pageviews;
				point.visitors = row.visitors;
			}
		}
		for (const row of sessionSeries.rows) {
			const point = points.get(Number(row.start));
			if (point) {
				point.sessions = row.sessions;
			}
		}
		const total = totals.rows[0] ?? { pageviews: 0, visitors: 0 };
		const sessions = cohort.rows[0] ?? {
			sessions: 0,
			bounces: 0,
			pageviews: 0,
			duration: null,
		};
		return {
			pageviews: total.pageviews,
			visitors: total.visitors,
			sessions: sessions.sessions,
			bounces: sessions.bounces,
			bounceRate:
				sessions.sessions > 0 ? sessions.bounces / sessions.sessions : null,
			pagesPerSession:
				sessions.sessions > 0 ? sessions.pageviews / sessions.sessions : null,
			avgSessionDurationMs:
				sessions.sessions > 0 && sessions.duration !== null
					? Math.round(sessions.duration)
					: null,
			series: [...points.entries()].map(([start, point]) => ({
				start: new Date(start).toISOString(),
				...point,
			})),
		};
	});
}

export const WEB_ANALYTICS_DIMENSIONS = [
	"path",
	"entry",
	"referrer",
	"device",
	"browser",
] as const;
export type WebAnalyticsDimension = (typeof WEB_ANALYTICS_DIMENSIONS)[number];

/**
 * Top values of one dimension over `[from, to)`. Page, device and browser
 * count pageviews and distinct visitors; entry page and referrer count the
 * sessions that started in the range.
 */
export async function webAnalyticsBreakdown(
	projectId: string,
	range: Pick<WebAnalyticsRange, "from" | "to" | "notBefore">,
	dimension: WebAnalyticsDimension,
	limit: number,
): Promise<{ key: string | null; count: number; visitors: number | null }[]> {
	const from = range.from.toISOString();
	const to = range.to.toISOString();
	const now = new Date().toISOString();
	const notBefore = range.notBefore.toISOString();
	const bounded = Math.max(1, Math.min(50, Math.floor(limit)));
	return await withStatementTimeout(10_000, async (tx) => {
		if (dimension === "entry" || dimension === "referrer") {
			const column = sql.raw(
				dimension === "entry" ? "entry_path" : "referrer_host",
			);
			const result = await tx.execute<{ key: string | null; count: number }>(
				sql`
				select ${column} as key, count(*)::int as count
				from ${webAnalyticsSession}
				where project_id = ${projectId}
					and started_at >= ${from}::timestamp and started_at < ${to}::timestamp
				and started_at >= ${notBefore}::timestamp
				and expires_at > ${now}::timestamp
				group by 1 order by 2 desc, 1 asc nulls first limit ${bounded}`,
			);
			return result.rows.map((row) => ({ ...row, visitors: null }));
		}
		const column = sql.raw(dimension);
		const result = await tx.execute<{
			key: string | null;
			count: number;
			visitors: number;
		}>(sql`
			select ${column} as key, count(*)::int as count,
				count(distinct visitor_hash)::int as visitors
			from ${webAnalyticsEvent}
			where project_id = ${projectId}
				and occurred_at >= ${from}::timestamp and occurred_at < ${to}::timestamp
				and occurred_at >= ${notBefore}::timestamp
				and expires_at > ${now}::timestamp
			group by 1 order by 2 desc, 1 asc limit ${bounded}`);
		return result.rows;
	});
}
