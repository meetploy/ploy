import { randomBytes } from "node:crypto";

import { HTTPException } from "hono/http-exception";

import { invalidateSWRCache, redisClient } from "@meetploy/cache";
import {
	db,
	productAnalyticsConfig,
	productAnalyticsKey,
	productAnalyticsEvent,
	productAnalyticsBudget,
	sql,
	withStatementTimeout,
	ProjectStatus,
	productAnalyticsPerson,
	productAnalyticsAlias,
	analyticsWebLink,
	analyticsRequestLink,
} from "@meetploy/db";
import { projectLogsOff, requestLogsOffSql } from "@meetploy/db/anonymous-rows";

import {
	analyticsCorrelationCacheKey,
	persistAnalyticsIdentities,
	resolveAnalyticsPersons,
} from "./analytics-identity.js";
import { assertAnalyticsAllowed } from "./analytics-request-logs.js";
import {
	deletedEventIds,
	PRODUCT_EVENT_SCOPE,
} from "./product-analytics-deletion.js";
import { cleanupExpiredProductAnalytics as cleanupAnalytics } from "./product-analytics-maintenance.js";
import {
	hashAnalyticsKey,
	incomingBatchSchema,
	normalizeEvent,
	MAX_QUERY_EVENTS,
	validateKeyOrigin,
	assertImmutableAnalyticsSchemas,
	configInputSchema,
	MAX_QUERY_BYTES,
} from "./product-analytics-validation.js";

import type {
	AnalyticsConfigInput,
	AnalyticsConfigRequest,
	IncomingEvent,
} from "./product-analytics-validation.js";

export type StoredAnalyticsEvent = typeof productAnalyticsEvent.$inferSelect;
/** personId is an unverified identify() grouping; actorId stays Auth-verified only. */
export type AnalyticsEventRecord = StoredAnalyticsEvent & {
	personId: string | null;
};
export const IDENTIFY_EVENT = "$identify";
export interface ProductAnalyticsStore {
	read: (
		projectId: string,
		start: Date,
		end: Date,
		now: Date,
	) => Promise<StoredAnalyticsEvent[]>;
}
export const postgresAnalyticsStore: ProductAnalyticsStore = {
	async read(projectId, start, end, now) {
		return await db.transaction(
			async (tx) => {
				await tx.execute(
					sql`SELECT set_config('statement_timeout', '2500', true)`,
				);
				const admission = await tx.execute<{
					eventCount: string;
					eventBytes: string;
				}>(sql`
				SELECT count(*)::text AS "eventCount",
				COALESCE(sum(octet_length(properties::text) + octet_length(dimensions::text) + 512), 0)::text AS "eventBytes"
				FROM ${productAnalyticsEvent}
				WHERE project_id = ${projectId}
				AND occurred_at >= ${start.toISOString()}::timestamp
				AND occurred_at < ${end.toISOString()}::timestamp
				AND expires_at > ${now.toISOString()}::timestamp
			`);
				const count = Number(admission.rows[0]?.eventCount);
				const bytes = Number(admission.rows[0]?.eventBytes);
				if (
					!Number.isSafeInteger(count) ||
					!Number.isSafeInteger(bytes) ||
					count < 0 ||
					bytes < 0
				) {
					throw new HTTPException(503, {
						message: "Analytics query admission unavailable",
					});
				}
				if (count > MAX_QUERY_EVENTS || bytes > MAX_QUERY_BYTES) {
					throw new HTTPException(413, {
						message:
							"Analytics query exceeds 50,000 events or 16 MiB; shorten the time range",
					});
				}
				const events = await tx.query.productAnalyticsEvent.findMany({
					where: {
						projectId,
						occurredAt: { gte: start, lt: end },
						expiresAt: { gt: now },
					},
					orderBy: { occurredAt: "asc", eventId: "asc" },
					limit: MAX_QUERY_EVENTS + 1,
				});
				if (events.length !== count || events.length > MAX_QUERY_EVENTS) {
					throw new HTTPException(503, {
						message: "Analytics history snapshot is incomplete",
					});
				}
				return events;
			},
			{ isolationLevel: "repeatable read", accessMode: "read only" },
		);
	},
};
const rateScript =
	"local n=redis.call('INCRBY',KEYS[1],ARGV[1]); if n==tonumber(ARGV[1]) then redis.call('EXPIRE',KEYS[1],120) end; return n";
export async function analyticsRateLimit(
	scope: string,
	limit: number,
	weight = 1,
	now = new Date(),
) {
	try {
		const count = Number(
			await boundedAdmission(
				redisClient.eval(
					rateScript,
					1,
					`product-analytics:rate:${scope}:${Math.floor(now.getTime() / 60000)}`,
					weight,
				),
			),
		);
		if (!Number.isFinite(count) || count > limit) {
			throw new HTTPException(429, {
				message: "Analytics rate limit exceeded",
			});
		}
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(503, {
			message: "Analytics admission control unavailable",
		});
	}
}
const dimensionScript =
	"if redis.call('SISMEMBER',KEYS[1],ARGV[1])==1 then return 1 end; if redis.call('SCARD',KEYS[1])>=200 then return 0 end; redis.call('SADD',KEYS[1],ARGV[1]); redis.call('EXPIRE',KEYS[1],3024000); return 1";
async function admitDimensions(
	projectId: string,
	events: StoredAnalyticsEvent[],
	now: Date,
) {
	const month = now.toISOString().slice(0, 7);
	const dimensions = new Map<string, Set<string>>();
	for (const e of events) {
		for (const [k, v] of Object.entries(e.dimensions)) {
			const values = dimensions.get(k) ?? new Set<string>();
			values.add(v);
			dimensions.set(k, values);
		}
	}
	try {
		const operations = [...dimensions].flatMap(([k, values]) =>
			[...values].map((v) =>
				redisClient.eval(
					dimensionScript,
					1,
					`product-analytics:dimensions:${projectId}:${month}:${k}`,
					v,
				),
			),
		);
		const results = await boundedAdmission(Promise.all(operations));
		if (results.some((result) => Number(result) !== 1)) {
			throw new HTTPException(429, {
				message: "Analytics dimension cardinality limit exceeded",
			});
		}
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(503, {
			message: "Analytics admission control unavailable",
		});
	}
}
const collectionDisabled = () =>
	new HTTPException(403, { message: "Analytics collection is disabled" });
export async function ingestProductAnalytics(
	token: string,
	origin: string | undefined,
	body: unknown,
	now = new Date(),
) {
	const batch = incomingBatchSchema.safeParse(body);
	if (!batch.success) {
		throw new HTTPException(400, {
			message: "Invalid analytics batch or missing opt-in consent",
		});
	}
	const key = await db.query.productAnalyticsKey.findFirst({
		where: { keyHash: hashAnalyticsKey(token), revokedAt: { isNull: true } },
		extras: { off: (table) => requestLogsOffSql(table.projectId) },
	});
	if (!key) {
		throw new HTTPException(401, { message: "Invalid analytics publish key" });
	}
	// Before the rate limit, whose Redis key tells the minute.
	if (key.off) {
		throw collectionDisabled();
	}
	await analyticsRateLimit(
		`ingest:${key.projectId}`,
		120,
		batch.data.events.length,
		now,
	);
	return await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${key.projectId}`},0))`,
		);
		const validKey = await tx.query.productAnalyticsKey.findFirst({
			where: { id: key.id, revokedAt: { isNull: true } },
		});
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId: key.projectId },
		});
		const project = await tx.query.project.findFirst({
			where: { id: key.projectId, status: { ne: ProjectStatus.DELETED } },
		});
		if (!validKey || !config?.enabled || projectLogsOff(project)) {
			throw collectionDisabled();
		}
		validateKeyOrigin(key.kind, origin, config.allowedOrigins);
		const normalized = batch.data.events.map((e) =>
			normalizeEvent(e, config, key.kind, now),
		);
		return await persistAnalyticsBatch(tx, config, normalized, now, {
			events: batch.data.events,
			source: key.kind,
		});
	});
}
export async function saveAnalyticsConfig(
	projectId: string,
	request: AnalyticsConfigRequest,
) {
	const input: AnalyticsConfigInput = configInputSchema.parse(request);
	const now = new Date();
	await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		if (input.enabled) {
			await assertAnalyticsAllowed(tx, projectId, "product");
		}
		const previous = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		if (previous) {
			assertImmutableAnalyticsSchemas(
				previous.eventSchemas,
				input.eventSchemas,
			);
		}
		await tx
			.insert(productAnalyticsConfig)
			.values({
				...input,
				projectId,
				pseudonymSecret: randomBytes(32).toString("hex"),
			})
			.onConflictDoUpdate({
				target: productAnalyticsConfig.projectId,
				set: {
					...input,
					updatedAt: new Date(
						Math.max(Date.now(), (previous?.updatedAt.getTime() ?? 0) + 1),
					),
				},
			});
		if (input.retentionDays < 30) {
			for (const table of [
				productAnalyticsPerson,
				productAnalyticsAlias,
				analyticsWebLink,
				analyticsRequestLink,
			]) {
				await tx.execute(
					sql`UPDATE ${table} SET expires_at = LEAST(expires_at, ${now.toISOString()}::timestamp + ${input.retentionDays} * INTERVAL '1 day') WHERE project_id=${projectId}`,
				);
			}
			await tx.execute(
				sql`UPDATE ${productAnalyticsEvent} SET expires_at = LEAST(expires_at, occurred_at + ${input.retentionDays} * INTERVAL '1 day') WHERE project_id=${projectId}`,
			);
		}
	});
	await invalidateSWRCache(analyticsCorrelationCacheKey(projectId));
}
export async function createAnalyticsKey(
	projectId: string,
	kind: "browser" | "server",
	name: string,
) {
	return await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		if (!config) {
			throw new HTTPException(409, {
				message: "Configure analytics before creating keys",
			});
		}
		const keys = await tx.query.productAnalyticsKey.findMany({
			where: { projectId },
			limit: 21,
		});
		if (keys.length >= 20) {
			throw new HTTPException(409, {
				message:
					"Maximum 20 analytics keys including revoked keys; delete analytics configuration to reset",
			});
		}
		const secret = `pa_${kind === "browser" ? "pub" : "srv"}_${randomBytes(32).toString("base64url")}`;
		const [key] = await tx
			.insert(productAnalyticsKey)
			.values({
				projectId,
				kind,
				name,
				keyHash: hashAnalyticsKey(secret),
				prefix: secret.slice(0, 15),
			})
			.returning({
				id: productAnalyticsKey.id,
				kind: productAnalyticsKey.kind,
				name: productAnalyticsKey.name,
				prefix: productAnalyticsKey.prefix,
				createdAt: productAnalyticsKey.createdAt,
			});
		return { ...key, key: secret };
	});
}
export async function revokeAnalyticsKey(projectId: string, keyId: string) {
	await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		await tx
			.update(productAnalyticsKey)
			.set({ revokedAt: new Date() })
			.where(
				sql`${productAnalyticsKey.projectId}=${projectId} AND ${productAnalyticsKey.id}=${keyId}`,
			);
	});
}
export async function deleteAnalyticsData(projectId: string) {
	await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		await tx
			.delete(productAnalyticsConfig)
			.where(sql`${productAnalyticsConfig.projectId}=${projectId}`);
	});
	await invalidateSWRCache(analyticsCorrelationCacheKey(projectId));
}
export async function cleanupExpiredProductAnalytics(
	limit = 1000,
	now = new Date(),
) {
	return await cleanupAnalytics(limit, now);
}
export async function readAnalyticsEvents(
	projectId: string,
	start: Date,
	end: Date,
	now = new Date(),
	store: ProductAnalyticsStore = postgresAnalyticsStore,
) {
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	const retention = config?.retentionDays ?? 30;
	if (
		!Number.isFinite(start.getTime()) ||
		!Number.isFinite(end.getTime()) ||
		start >= end ||
		end.getTime() - start.getTime() > 30 * 86400000 ||
		end.getTime() > now.getTime() + 300000
	) {
		throw new HTTPException(400, {
			message: "Invalid analytics time range (maximum 30 days)",
		});
	}
	await analyticsRateLimit(`query:${projectId}`, 30, 1, now);
	const events = await store.read(
		projectId,
		new Date(Math.max(start.getTime(), now.getTime() - retention * 86400000)),
		end,
		now,
	);
	const persons = await resolveAnalyticsPersons(
		db,
		projectId,
		events.map((event) => event.anonymousId),
		now,
	);
	return events.map(
		(event): AnalyticsEventRecord => ({
			...event,
			personId: persons.get(event.anonymousId) ?? null,
		}),
	);
}
async function boundedAdmission<T>(operation: Promise<T>): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			operation,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() =>
						reject(
							new HTTPException(503, {
								message: "Analytics admission control timed out",
							}),
						),
					1000,
				);
				timeout.unref();
			}),
		]);
	} finally {
		if (timeout) {
			clearTimeout(timeout);
		}
	}
}
type AnalyticsTransaction = Parameters<
	Parameters<typeof withStatementTimeout>[1]
>[0];
async function persistAnalyticsBatch(
	tx: AnalyticsTransaction,
	config: typeof productAnalyticsConfig.$inferSelect,
	events: StoredAnalyticsEvent[],
	now: Date,
	identity?: { events: IncomingEvent[]; source: "browser" | "server" },
) {
	if (events.some((e) => e.expiresAt <= now)) {
		throw new HTTPException(400, {
			message: "Event is outside project retention",
		});
	}
	await admitDimensions(config.projectId, events, now);
	const month = now.toISOString().slice(0, 7);
	await tx
		.insert(productAnalyticsBudget)
		.values({ projectId: config.projectId, month, events: 0 })
		.onConflictDoNothing();
	const budget = await tx.query.productAnalyticsBudget.findFirst({
		where: { projectId: config.projectId, month },
	});
	if (!budget) {
		throw new HTTPException(503, { message: "Analytics budget unavailable" });
	}
	const deleted = await deletedEventIds(
		tx,
		config.projectId,
		PRODUCT_EVENT_SCOPE,
		events.map((e) => e.eventId),
	);
	const admitted = events.filter((e) => !deleted.has(e.eventId));
	const inserted = admitted.length
		? await tx
				.insert(productAnalyticsEvent)
				.values(admitted)
				.onConflictDoNothing()
				.returning({ eventId: productAnalyticsEvent.eventId })
		: [];
	if (identity && inserted.length) {
		const ids = new Set(inserted.map((event) => event.eventId));
		await persistAnalyticsIdentities(
			tx,
			config,
			identity.events.filter((event) => ids.has(event.id)),
			identity.source,
			now,
		);
	}
	if (budget.events + inserted.length > config.monthlyEventLimit) {
		throw new HTTPException(429, {
			message: "Project monthly analytics limit reached",
		});
	}
	await tx
		.update(productAnalyticsBudget)
		.set({ events: budget.events + inserted.length })
		.where(
			sql`${productAnalyticsBudget.projectId}=${config.projectId} AND ${productAnalyticsBudget.month}=${month}`,
		);
	return {
		accepted: inserted.length,
		duplicates: events.length - inserted.length,
	};
}
/** Internal Auth runtime adapter; never exposed as an HTTP trust flag. */
export async function ingestVerifiedAuthAnalytics(
	projectId: string,
	origin: string,
	body: unknown,
	actorId: string,
	expectedSecret: string,
	expectedGeneration: string,
	now: Date = new Date(),
) {
	const batch = incomingBatchSchema.safeParse(body);
	if (!batch.success || !/^pauth_[0-9a-f]{64}$/.test(actorId)) {
		throw new HTTPException(400, {
			message: "Invalid verified analytics batch",
		});
	}
	await analyticsRateLimit(
		`ingest:${projectId}`,
		120,
		batch.data.events.length,
		now,
	);
	return await withStatementTimeout(2500, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
		);
		const config = await tx.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		const project = await tx.query.project.findFirst({
			where: { id: projectId, status: { ne: ProjectStatus.DELETED } },
		});
		if (
			!config?.enabled ||
			!config.authIdentityEnabled ||
			config.pseudonymSecret !== expectedSecret ||
			config.updatedAt.toISOString() !== expectedGeneration ||
			projectLogsOff(project)
		) {
			throw new HTTPException(403, {
				message: "Verified analytics collection is disabled",
			});
		}
		validateKeyOrigin("browser", origin, config.allowedOrigins);

		return await persistAnalyticsBatch(
			tx,
			config,
			batch.data.events.map((e) => ({
				...normalizeEvent(e, config, "browser", now),
				actorId,
			})),
			now,
			{ events: batch.data.events, source: "browser" },
		);
	});
}
