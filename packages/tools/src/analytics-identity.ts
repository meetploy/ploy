import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { getSWRCache } from "@meetploy/cache";
import {
	analyticsRequestLink,
	analyticsWebLink,
	db,
	productAnalyticsAlias,
	productAnalyticsConfig,
	productAnalyticsEvent,
	productAnalyticsPerson,
	sql,
	withStatementTimeout,
} from "@meetploy/db";

import {
	analyticsPseudonym,
	identityLookup,
} from "./analytics-identity-schema.js";

import type {
	AnalyticsIdentity as Identity,
	IdentityConfig,
} from "./analytics-identity-schema.js";
import type { IncomingEvent } from "./product-analytics-validation.js";

export {
	analyticsIdentitySchema,
	analyticsPseudonym,
	identityLookup,
} from "./analytics-identity-schema.js";
export type {
	AnalyticsIdentity,
	IdentityConfig,
} from "./analytics-identity-schema.js";

export const MAX_PERSON_CONTEXTS = 5000;
const MAX_JOURNEY_LINKS = 50000;
const DAY_MS = 86400000;
type Transaction = Parameters<Parameters<typeof withStatementTimeout>[1]>[0];
function textArray(values: string[]) {
	return sql`${sql.param(values)}::text[]`;
}
async function lockConfig(
	tx: Transaction,
	projectId: string,
	mode: "share" | "update",
) {
	const [config] = await tx
		.select()
		.from(productAnalyticsConfig)
		.where(sql`${productAnalyticsConfig.projectId} = ${projectId}`)
		.for(mode);
	return config;
}
/**
 * Persist only freshly inserted events: retries never alter profiles.
 * Aliases are first-wins and traits follow event time. Browser claims cannot
 * mutate or extend server-asserted profiles.
 */
export async function persistAnalyticsIdentities(
	tx: Transaction,
	config: IdentityConfig,
	events: IncomingEvent[],
	source: "browser" | "server",
	now: Date,
): Promise<void> {
	if (!config.identifiedUsersEnabled) {
		return;
	}
	const seen = new Set<string>();
	const latest = new Map<
		string,
		{ id: string; anonymousHash: string; identity: Identity; at: Date }
	>();
	for (const event of events) {
		if (seen.has(event.id)) {
			continue;
		}
		seen.add(event.id);
		if (!event.identity) {
			continue;
		}
		const id = identityLookup(config, "person", event.identity.distinctId);
		const anonymousHash = analyticsPseudonym(config, event.anonymousId);
		const at = new Date(event.timestamp);
		const key = `${anonymousHash}\0${id}`;
		const previous = latest.get(key);
		if (!previous || at >= previous.at) {
			latest.set(key, { id, anonymousHash, identity: event.identity, at });
		}
	}
	const expiresAt = new Date(now.getTime() + config.retentionDays * DAY_MS);
	for (const { id, anonymousHash, identity, at } of [...latest.values()].sort(
		(a, b) => a.at.getTime() - b.at.getTime(),
	)) {
		const alias = await tx.query.productAnalyticsAlias.findFirst({
			where: { projectId: config.projectId, anonymousHash },
		});
		if (alias && alias.expiresAt > now && alias.personId !== id) {
			continue;
		}
		const previous = await tx.query.productAnalyticsPerson.findFirst({
			where: { id, projectId: config.projectId },
		});
		const live = previous !== undefined && previous.expiresAt > now;
		if (live && source === "browser" && previous.assertion === "server") {
			continue;
		}
		const promotion =
			live && source === "server" && previous.assertion === "browser";
		const stale = live && !promotion && at < previous.lastSeenAt;
		const keep = <T>(value: T | undefined, fallback: T) =>
			value !== undefined ? value : live ? undefined : fallback;
		const email = keep(identity.email, null);
		const organizationId = keep(identity.organizationId, null);
		const traits = stale
			? {}
			: {
					assertion: source,
					...(email !== undefined
						? {
								email,
								emailHash: email && identityLookup(config, "email", email),
							}
						: {}),
					...(organizationId !== undefined
						? {
								organizationId,
								organizationHash:
									organizationId &&
									identityLookup(config, "organization", organizationId),
							}
						: {}),
				};
		const firstSeenAt =
			live && previous.firstSeenAt < at ? previous.firstSeenAt : at;
		const lastSeenAt =
			live && previous.lastSeenAt > at ? previous.lastSeenAt : at;
		await tx
			.insert(productAnalyticsPerson)
			.values({
				id,
				projectId: config.projectId,
				distinctId: identity.distinctId,
				assertion: source,
				...traits,
				firstSeenAt,
				lastSeenAt,
				expiresAt,
			})
			.onConflictDoUpdate({
				target: productAnalyticsPerson.id,
				set: stale
					? { firstSeenAt }
					: { ...traits, firstSeenAt, lastSeenAt, expiresAt },
				setWhere: sql`${productAnalyticsPerson.projectId} = ${config.projectId}`,
			});
		const aliasInsert = tx.insert(productAnalyticsAlias).values({
			projectId: config.projectId,
			anonymousHash,
			personId: id,
			expiresAt: stale ? previous.expiresAt : expiresAt,
		});
		await (stale
			? aliasInsert.onConflictDoNothing()
			: aliasInsert.onConflictDoUpdate({
					target: [
						productAnalyticsAlias.projectId,
						productAnalyticsAlias.anonymousHash,
					],
					set: { personId: id, expiresAt },
				}));
		if (promotion) {
			// Browser-asserted contexts are not trusted once the server vouches
			// for this person; their events stay, unattributed.
			await tx
				.delete(productAnalyticsAlias)
				.where(
					sql`${productAnalyticsAlias.projectId} = ${config.projectId} AND ${productAnalyticsAlias.personId} = ${id} AND ${productAnalyticsAlias.anonymousHash} <> ${anonymousHash}`,
				);
		}
	}
}
/** Resolve active person IDs for pseudonymous contexts of one project. */
export async function resolveAnalyticsPersons(
	tx: Pick<Transaction, "execute">,
	projectId: string,
	anonymousHashes: string[],
	now: Date,
): Promise<Map<string, string>> {
	const hashes = [...new Set(anonymousHashes)];
	if (!hashes.length) {
		return new Map();
	}
	const rows = await tx.execute<{ anonymousHash: string; personId: string }>(
		sql`SELECT a.anonymous_hash AS "anonymousHash", a.person_id AS "personId"
		FROM ${productAnalyticsAlias} a
		JOIN ${productAnalyticsPerson} p ON p.id = a.person_id AND p.project_id = a.project_id
		WHERE a.project_id = ${projectId}
		AND a.anonymous_hash = ANY(${textArray(hashes)})
		AND a.expires_at > ${now.toISOString()}::timestamp
		AND p.expires_at > ${now.toISOString()}::timestamp`,
	);
	return new Map(rows.rows.map((row) => [row.anonymousHash, row.personId]));
}
export async function analyticsPeople(
	projectId: string,
	query: {
		search?: string;
		email?: string;
		organizationId?: string;
		offset: number;
		limit: number;
	},
	now = new Date(),
) {
	return await withStatementTimeout(2500, async (tx) => {
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		if (!config) {
			return { people: [], hasMore: false };
		}
		const people = await tx.query.productAnalyticsPerson.findMany({
			where: {
				projectId,
				expiresAt: { gt: now },
				...(query.search
					? {
							OR: [
								{ id: identityLookup(config, "person", query.search) },
								{ emailHash: identityLookup(config, "email", query.search) },
								{
									organizationHash: identityLookup(
										config,
										"organization",
										query.search,
									),
								},
							],
						}
					: {}),
				...(query.email
					? { emailHash: identityLookup(config, "email", query.email) }
					: {}),
				...(query.organizationId
					? {
							organizationHash: identityLookup(
								config,
								"organization",
								query.organizationId,
							),
						}
					: {}),
			},
			columns: {
				id: true,
				projectId: true,
				distinctId: true,
				email: true,
				organizationId: true,
				assertion: true,
				firstSeenAt: true,
				lastSeenAt: true,
				expiresAt: true,
			},
			orderBy: { lastSeenAt: "desc", id: "asc" },
			limit: query.limit + 1,
			offset: query.offset,
		});
		return {
			people: people.slice(0, query.limit),
			hasMore: people.length > query.limit,
		};
	});
}
function correlationConfig(
	config: typeof productAnalyticsConfig.$inferSelect | undefined,
	contextId: string,
) {
	return config?.enabled && config.correlationEnabled
		? {
				hash: analyticsPseudonym(config, contextId),
				expiresAt: (now: Date) =>
					new Date(now.getTime() + config.retentionDays * DAY_MS),
			}
		: undefined;
}
export function analyticsCorrelationCacheKey(projectId: string): string {
	return `product-analytics:correlation:${projectId}`;
}
/**
 * Unauthenticated beacons and requests check a short-lived cached flag before
 * opening a transaction; the locked config row stays the authority.
 */
async function correlationActive(projectId: string): Promise<boolean> {
	const state = await getSWRCache(
		analyticsCorrelationCacheKey(projectId),
		async () => {
			const config = await db.query.productAnalyticsConfig.findFirst({
				where: { projectId },
				columns: { enabled: true, correlationEnabled: true },
			});
			return { active: Boolean(config?.enabled && config.correlationEnabled) };
		},
		{ freshSeconds: 10, staleSeconds: 20, staleIfErrorSeconds: 60 },
	);
	return state.active;
}
/**
 * Link a request log to a consented analytics context. The share lock on the
 * project config serializes against disabling correlation and erasure.
 */
export async function recordAnalyticsRequestLink(
	projectId: string,
	requestId: string,
	contextId: string | undefined,
	now = new Date(),
): Promise<boolean> {
	if (
		!contextId ||
		!z.uuid().safeParse(contextId).success ||
		!(await correlationActive(projectId))
	) {
		return false;
	}
	return await withStatementTimeout(2500, async (tx) => {
		const link = correlationConfig(
			await lockConfig(tx, projectId, "share"),
			contextId,
		);
		if (!link) {
			return false;
		}
		const inserted = await tx
			.insert(analyticsRequestLink)
			.values({
				projectId,
				requestId,
				correlationHash: link.hash,
				expiresAt: link.expiresAt(now),
			})
			.onConflictDoNothing()
			.returning({ requestId: analyticsRequestLink.requestId });
		return inserted.length > 0;
	});
}
/**
 * Link a stored Web Analytics pageview to a consented analytics context. The
 * pageview must still exist; its share lock serializes against Web data
 * erasure, and the first link for a pageview wins.
 */
export async function recordAnalyticsWebLink(
	projectId: string,
	eventId: string,
	contextId: string | undefined,
	now = new Date(),
): Promise<boolean> {
	if (
		!contextId ||
		!z.uuid().safeParse(contextId).success ||
		!(await correlationActive(projectId))
	) {
		return false;
	}
	return await withStatementTimeout(2500, async (tx) => {
		const link = correlationConfig(
			await lockConfig(tx, projectId, "share"),
			contextId,
		);
		if (!link) {
			return false;
		}
		const result = await tx.execute(
			sql`INSERT INTO ${analyticsWebLink} (project_id, event_id, correlation_hash, expires_at)
			SELECT e.project_id, e.event_id, ${link.hash}, ${link.expiresAt(now).toISOString()}::timestamp
			FROM web_analytics_event e
			WHERE e.project_id = ${projectId} AND e.event_id = ${eventId}
			AND e.expires_at > ${now.toISOString()}::timestamp
			FOR SHARE OF e
			ON CONFLICT DO NOTHING`,
		);
		return (result.rowCount ?? 0) > 0;
	});
}
/**
 * Erase one person: their profile, aliases, product events from every aliased
 * context and the links joining those contexts to pageviews and requests.
 * Pageviews and request logs stay as anonymous operational data.
 */
export async function eraseAnalyticsPerson(
	projectId: string,
	personId: string,
) {
	return await withStatementTimeout(30000, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		await lockConfig(tx, projectId, "update");
		const person = await tx.query.productAnalyticsPerson.findFirst({
			where: { projectId, id: personId },
			columns: { id: true },
		});
		if (!person) {
			throw new HTTPException(404, { message: "Person not found" });
		}
		const aliases = await tx.query.productAnalyticsAlias.findMany({
			where: { projectId, personId },
			columns: { anonymousHash: true },
		});
		const hashes = aliases.map((alias) => alias.anonymousHash);
		const remove = async (table: "event" | "web" | "request") => {
			if (!hashes.length) {
				return 0;
			}
			const statement =
				table === "event"
					? sql`DELETE FROM ${productAnalyticsEvent} WHERE project_id = ${projectId} AND anonymous_id = ANY(${textArray(hashes)})`
					: sql`DELETE FROM ${table === "web" ? analyticsWebLink : analyticsRequestLink} WHERE project_id = ${projectId} AND correlation_hash = ANY(${textArray(hashes)})`;
			return (await tx.execute(statement)).rowCount ?? 0;
		};
		const deletedEvents = await remove("event");
		const unlinkedPageviews = await remove("web");
		const unlinkedRequests = await remove("request");
		await tx
			.delete(productAnalyticsPerson)
			.where(
				sql`${productAnalyticsPerson.projectId} = ${projectId} AND ${productAnalyticsPerson.id} = ${personId}`,
			);
		return { deletedEvents, unlinkedPageviews, unlinkedRequests };
	});
}
/**
 * Erase every profile, alias and correlation link of a project. Product
 * events stay as pseudonymous, unidentified history.
 */
export async function eraseAnalyticsIdentityData(projectId: string) {
	return await withStatementTimeout(30000, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		await lockConfig(tx, projectId, "update");
		const deletedPeople = (
			await tx.execute(
				sql`DELETE FROM ${productAnalyticsPerson} WHERE project_id = ${projectId}`,
			)
		).rowCount;
		const unlinkedPageviews = (
			await tx.execute(
				sql`DELETE FROM ${analyticsWebLink} WHERE project_id = ${projectId}`,
			)
		).rowCount;
		const unlinkedRequests = (
			await tx.execute(
				sql`DELETE FROM ${analyticsRequestLink} WHERE project_id = ${projectId}`,
			)
		).rowCount;
		return {
			deletedPeople: deletedPeople ?? 0,
			unlinkedPageviews: unlinkedPageviews ?? 0,
			unlinkedRequests: unlinkedRequests ?? 0,
		};
	});
}
function journeyWindow(
	query: { start?: string; end?: string },
	now: Date,
): { start: Date; end: Date } {
	const end = query.end ? new Date(query.end) : now;
	const start = query.start
		? new Date(query.start)
		: new Date(end.getTime() - 7 * DAY_MS);
	if (
		!Number.isFinite(start.getTime()) ||
		!Number.isFinite(end.getTime()) ||
		start >= end ||
		end.getTime() - start.getTime() > 30 * DAY_MS ||
		end.getTime() > now.getTime() + 300000
	) {
		throw new HTTPException(400, {
			message: "Choose a time range of at most 30 days",
		});
	}
	return { start, end };
}
export async function analyticsVisits(
	projectId: string,
	query: { start?: string; end?: string; offset: number; limit: number },
	now = new Date(),
) {
	const { start, end } = journeyWindow(query, now);
	return await withStatementTimeout(2500, async (tx) => {
		const events = await tx.query.webAnalyticsEvent.findMany({
			where: {
				projectId,
				occurredAt: { gte: start, lt: end },
				expiresAt: { gt: now },
			},
			orderBy: { occurredAt: "desc", eventId: "desc" },
			limit: query.limit + 1,
			offset: query.offset,
		});
		const links = events.length
			? await tx.query.analyticsWebLink.findMany({
					where: {
						projectId,
						eventId: { in: events.map((event) => event.eventId) },
						expiresAt: { gt: now },
					},
					columns: { eventId: true },
				})
			: [];
		const linked = new Set(links.map((link) => link.eventId));
		return {
			visits: events.slice(0, query.limit).map((event) => ({
				eventId: event.eventId,
				path: event.path,
				occurredAt: event.occurredAt,
				device: event.device,
				browser: event.browser,
				correlated: linked.has(event.eventId),
			})),
			hasMore: events.length > query.limit,
		};
	});
}
export async function analyticsJourney(
	projectId: string,
	query: {
		personId?: string;
		webEventId?: string;
		offset: number;
		limit: number;
		start?: string;
		end?: string;
	},
	now = new Date(),
) {
	const { start, end } = journeyWindow(query, now);
	return await withStatementTimeout(2500, async (tx) => {
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		const person =
			query.personId && config
				? await tx.query.productAnalyticsPerson.findFirst({
						where: { projectId, id: query.personId, expiresAt: { gt: now } },
					})
				: undefined;
		if (query.personId && !person) {
			throw new HTTPException(404, { message: "Person not found" });
		}
		const aliases = person
			? await tx.query.productAnalyticsAlias.findMany({
					where: { projectId, personId: person.id, expiresAt: { gt: now } },
					columns: { anonymousHash: true },
					limit: MAX_PERSON_CONTEXTS + 1,
				})
			: [];
		if (aliases.length > MAX_PERSON_CONTEXTS) {
			throw new HTTPException(413, {
				message: "Person has too many contexts for this journey",
			});
		}
		const rootWeb = query.webEventId
			? await tx.query.webAnalyticsEvent.findFirst({
					where: {
						projectId,
						eventId: query.webEventId,
						expiresAt: { gt: now },
						occurredAt: { gte: start, lt: end },
					},
				})
			: undefined;
		if (query.webEventId && !rootWeb) {
			throw new HTTPException(404, {
				message: "Pageview not found in this time range",
			});
		}
		const rootLink =
			rootWeb && config
				? await tx.query.analyticsWebLink.findFirst({
						where: {
							projectId,
							eventId: rootWeb.eventId,
							expiresAt: { gt: now },
						},
					})
				: undefined;
		const contexts = [
			...new Set([
				...aliases.map((alias) => alias.anonymousHash),
				...(rootLink ? [rootLink.correlationHash] : []),
			]),
		];
		const resolved =
			!person && rootLink
				? await resolveAnalyticsPersons(tx, projectId, contexts, now)
				: new Map<string, string>();
		const linkedPersonId = person?.id ?? resolved.get(contexts[0] ?? "");
		const limit = query.limit + 1;
		const product = contexts.length
			? await tx.query.productAnalyticsEvent.findMany({
					where: {
						projectId,
						anonymousId: { in: contexts },
						expiresAt: { gt: now },
						occurredAt: { gte: start, lt: end },
					},
					orderBy: { occurredAt: "desc", eventId: "desc" },
					limit,
					offset: query.offset,
				})
			: [];
		const correlated = contexts.length > 0;
		if (correlated) {
			const sizes = await tx.execute<{ web: string; requests: string }>(
				sql`SELECT
				(SELECT count(*) FROM (SELECT 1 FROM ${analyticsWebLink} WHERE project_id = ${projectId} AND correlation_hash = ANY(${textArray(contexts)}) LIMIT ${MAX_JOURNEY_LINKS + 1}) w)::text AS web,
				(SELECT count(*) FROM (SELECT 1 FROM ${analyticsRequestLink} WHERE project_id = ${projectId} AND correlation_hash = ANY(${textArray(contexts)}) LIMIT ${MAX_JOURNEY_LINKS + 1}) r)::text AS requests`,
			);
			const row = sizes.rows[0];
			if (
				Number(row?.web) > MAX_JOURNEY_LINKS ||
				Number(row?.requests) > MAX_JOURNEY_LINKS
			) {
				throw new HTTPException(413, {
					message: "Journey exceeds the query limit",
				});
			}
		}
		const webIds = correlated
			? (
					await tx.execute<{ eventId: string }>(
						sql`SELECT e.event_id AS "eventId"
						FROM ${analyticsWebLink} l
						JOIN web_analytics_event e ON e.project_id = l.project_id AND e.event_id = l.event_id
						WHERE l.project_id = ${projectId}
						AND l.correlation_hash = ANY(${textArray(contexts)})
						AND l.expires_at > ${now.toISOString()}::timestamp
						AND e.expires_at > ${now.toISOString()}::timestamp
						AND e.occurred_at >= ${start.toISOString()}::timestamp
						AND e.occurred_at < ${end.toISOString()}::timestamp
						ORDER BY e.occurred_at DESC, e.event_id DESC
						LIMIT ${limit} OFFSET ${query.offset}`,
					)
				).rows.map((row) => row.eventId)
			: [];
		const web = webIds.length
			? await tx.query.webAnalyticsEvent.findMany({
					where: { projectId, eventId: { in: webIds } },
					orderBy: { occurredAt: "desc", eventId: "desc" },
				})
			: rootWeb && query.offset === 0
				? [rootWeb]
				: [];
		const requestIds = correlated
			? (
					await tx.execute<{ id: string }>(
						sql`SELECT r.id
						FROM ${analyticsRequestLink} l
						JOIN request_log r ON r.id = l.request_id
						JOIN deployment d ON d.id = r.deployment_id
						WHERE l.project_id = ${projectId}
						AND d.project_id = ${projectId}
						AND l.correlation_hash = ANY(${textArray(contexts)})
						AND l.expires_at > ${now.toISOString()}::timestamp
						AND r.timestamp >= ${start.toISOString()}::timestamp
						AND r.timestamp < ${end.toISOString()}::timestamp
						ORDER BY r.timestamp DESC, r.id DESC
						LIMIT ${limit} OFFSET ${query.offset}`,
					)
				).rows.map((row) => row.id)
			: [];
		const requests = requestIds.length
			? await tx.query.requestLog.findMany({
					where: { id: { in: requestIds }, deployment: { projectId } },
					columns: {
						id: true,
						requestId: true,
						traceId: true,
						timestamp: true,
						method: true,
						path: true,
						statusCode: true,
						wallTime: true,
					},
					orderBy: { timestamp: "desc", id: "desc" },
				})
			: [];
		return {
			person: person
				? {
						id: person.id,
						distinctId: person.distinctId,
						email: person.email,
						organizationId: person.organizationId,
						assertion: person.assertion,
					}
				: null,
			correlated,
			product: product.slice(0, query.limit).map((event) => ({
				...event,
				personId: linkedPersonId ?? null,
			})),
			web: web.slice(0, query.limit),
			requests: requests.slice(0, query.limit),
			hasMore:
				product.length > query.limit ||
				webIds.length > query.limit ||
				requestIds.length > query.limit,
		};
	});
}
