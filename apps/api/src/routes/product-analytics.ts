import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { authorizeAnalyticsDeletion as authorizeDeletion } from "@/lib/product-analytics-access.js";
import { boundedAnalyticsBody } from "@/lib/product-analytics-body.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertVisitsAvailable } from "@/lib/visits-available.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";
import {
	configInputSchema,
	incomingBatchSchema,
	MAX_BATCH_BYTES,
	publicConfig,
} from "@/services/product-analytics-validation.js";
import {
	analyticsRateLimit,
	IDENTIFY_EVENT,
	createAnalyticsKey,
	deleteAnalyticsData,
	ingestProductAnalytics,
	readAnalyticsEvents,
	revokeAnalyticsKey,
	saveAnalyticsConfig,
} from "@/services/product-analytics.js";

import { db } from "@meetploy/db";
import { BOT_UA_PATTERN } from "@meetploy/shared";
import {
	analyticsJourney,
	analyticsPeople,
	analyticsVisits,
	eraseAnalyticsIdentityData,
	eraseAnalyticsPerson,
} from "@meetploy/tools/analytics-identity";
import {
	deleteAnalyticsEvents,
	listAnalyticsDeletions,
	MAX_BULK_DELETE,
} from "@meetploy/tools/product-analytics-deletion";

import type { AnalyticsEventRecord } from "@/services/product-analytics.js";
import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const productAnalyticsIngest = new OpenAPIHono<ServerTypes>();
productAnalyticsIngest.use("/ingest", async (c, next) => {
	if (
		c.req.header("Authorization")?.startsWith("Bearer pa_pub_") &&
		knownBot.test((c.req.header("User-Agent") ?? "").slice(0, 1024))
	) {
		throw new HTTPException(403, {
			message: "Known automated browser analytics traffic is excluded",
		});
	}
	await next();
});
productAnalyticsIngest.use("*", async (c, next) => {
	await analyticsRateLimit("public", 2000);
	c.header("Cache-Control", "no-store");
	await next();
});
productAnalyticsIngest.options("/ingest", (c) => {
	const origin = c.req.header("Origin");
	if (origin && origin !== "null") {
		c.header("Access-Control-Allow-Origin", origin);
		c.header("Vary", "Origin");
	}
	c.header("Access-Control-Allow-Methods", "POST");
	c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
	c.header("Access-Control-Max-Age", "600");
	return c.body(null, 204);
});
productAnalyticsIngest.use("/ingest", boundedAnalyticsBody(MAX_BATCH_BYTES));
productAnalyticsIngest.openapi(
	createRoute({
		method: "post",
		path: "/ingest",
		request: {
			body: {
				required: true,
				content: { "application/json": { schema: incomingBatchSchema } },
			},
		},
		responses: {
			202: {
				description: "Committed analytics events",
				content: {
					"application/json": {
						schema: z.object({ accepted: z.number(), duplicates: z.number() }),
					},
				},
			},
		},
	}),
	async (c) => {
		const token = c.req
			.header("Authorization")
			?.match(/^Bearer (pa_(?:pub|srv)_[A-Za-z0-9_-]{43})$/)?.[1];
		if (!token) {
			throw new HTTPException(401, {
				message: "Analytics publish key required",
			});
		}
		const result = await ingestProductAnalytics(
			token,
			c.req.header("Origin"),
			c.req.valid("json"),
		);
		const origin = c.req.header("Origin");
		if (origin) {
			c.header("Access-Control-Allow-Origin", origin);
			c.header("Vary", "Origin");
		}
		return c.json(result, 202);
	},
);
export const productAnalyticsRoutes = new OpenAPIHono<ServerTypes>();
productAnalyticsRoutes.use("*", boundedAnalyticsBody(65536));
const params = z.object({ projectId: z.string().min(1).max(64) });
const confirmation = z.object({ confirmation: z.literal("DELETE") }).strict();
const dimensionSchema = z.enum([
	"path",
	"referrer",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"country",
	"device",
]);
const dateRange = {
	start: z.iso.datetime({ offset: true }).optional(),
	end: z.iso.datetime({ offset: true }).optional(),
};
const querySchema = z.object({
	...dateRange,
	limit: z.coerce.number().int().min(1).max(100).default(100),
	offset: z.coerce.number().int().min(0).max(5000).default(0),
	name: z.string().max(64).optional(),
});
const storedEventSchema = z.object({
	projectId: z.string(),
	eventId: z.string(),
	name: z.string(),
	version: z.number(),
	occurredAt: z.string(),
	receivedAt: z.string(),
	expiresAt: z.string(),
	anonymousId: z.string(),
	actorId: z.string().nullable(),
	personId: z.string().nullable(),
	source: z.enum(["browser", "server"]),
	properties: z.record(
		z.string(),
		z.union([z.string(), z.number(), z.boolean(), z.null()]),
	),
	dimensions: z.record(z.string(), z.string()),
});
const keySchema = z.object({
	id: z.string(),
	kind: z.enum(["browser", "server"]),
	name: z.string(),
	prefix: z.string(),
	createdAt: z.string(),
	revokedAt: z.string().nullable(),
});
const pageSchema = z.object({
	events: z.array(storedEventSchema),
	total: z.number(),
	limit: z.number(),
	offset: z.number(),
});
const ok = z.object({ success: z.boolean() });
const jsonBody = <T extends z.ZodType>(schema: T) => ({
	required: true,
	content: { "application/json": { schema } },
});
const response = <T extends z.ZodType>(schema: T) => ({
	200: {
		description: "Product analytics response",
		content: { "application/json": { schema } },
	},
});
async function authorize(
	c: Context<ServerTypes>,
	projectId: string,
	mutate = false,
) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const project = await verifyProjectAccess(user.id, projectId);
	if (mutate) {
		await assertOrganizationManager(user.id, project.organizationId);
	}
	return project;
}
const prefix = "/{projectId}/product-analytics";
productAnalyticsRoutes.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/config`,
		request: { params },
		responses: response(configInputSchema),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		return c.json(
			publicConfig(
				await db.query.productAnalyticsConfig.findFirst({
					where: { projectId },
				}),
			),
		);
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "put",
		path: `${prefix}/config`,
		request: { params, body: jsonBody(configInputSchema) },
		responses: response(configInputSchema),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId, true);
		const input = c.req.valid("json");
		await saveAnalyticsConfig(projectId, input);
		return c.json(input);
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/config`,
		request: { params, body: jsonBody(confirmation) },
		responses: response(ok),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId, true);
		await deleteAnalyticsData(projectId);
		return c.json({ success: true });
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/keys`,
		request: { params },
		responses: response(z.object({ keys: z.array(keySchema) })),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		const keys = await db.query.productAnalyticsKey.findMany({
			where: { projectId },
			columns: {
				id: true,
				kind: true,
				name: true,
				prefix: true,
				createdAt: true,
				revokedAt: true,
			},
			limit: 20,
			orderBy: { createdAt: "desc" },
		});
		return c.json({
			keys: keys.map((k) => ({
				...k,
				createdAt: k.createdAt.toISOString(),
				revokedAt: k.revokedAt?.toISOString() ?? null,
			})),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/keys`,
		request: {
			params,
			body: jsonBody(
				z
					.object({
						kind: z.enum(["browser", "server"]),
						name: z.string().min(1).max(64),
					})
					.strict(),
			),
		},
		responses: response(
			keySchema.omit({ revokedAt: true }).extend({ key: z.string() }),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId, true);
		const input = c.req.valid("json");
		const key = await createAnalyticsKey(projectId, input.kind, input.name);
		return c.json({ ...key, createdAt: key.createdAt.toISOString() });
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/keys/{keyId}`,
		request: {
			params: params.extend({ keyId: z.string().min(1).max(64) }),
			body: jsonBody(confirmation),
		},
		responses: response(ok),
	}),
	async (c) => {
		const { projectId, keyId } = c.req.valid("param");
		await authorize(c, projectId, true);
		await revokeAnalyticsKey(projectId, keyId);
		return c.json({ success: true });
	},
);
function serialize(event: AnalyticsEventRecord) {
	return {
		...event,
		actorId: event.actorId ?? null,
		personId: event.personId ?? null,
		occurredAt: event.occurredAt.toISOString(),
		receivedAt: event.receivedAt.toISOString(),
		expiresAt: event.expiresAt.toISOString(),
	};
}
async function queryEvents(
	projectId: string,
	range: { start?: string; end?: string },
	now = new Date(),
) {
	const end = range.end ? new Date(range.end) : now;
	const start = range.start
		? new Date(range.start)
		: new Date(end.getTime() - 7 * 86400000);
	return await readAnalyticsEvents(projectId, start, end, now);
}
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/events`,
		request: { params, query: querySchema },
		responses: response(pageSchema),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		const q = c.req.valid("query");
		const events = (await queryEvents(projectId, q))
			.filter((e) => !q.name || e.name === q.name)
			.reverse();
		return c.json({
			events: events.slice(q.offset, q.offset + q.limit).map(serialize),
			total: events.length,
			limit: q.limit,
			offset: q.offset,
		});
	},
);
const deletionResult = ok.extend({
	deleted: z.number(),
	deletedPeople: z.number(),
});
const deletionDescription =
	"Owners and admins only. Reports, journeys and actor counts are read from the remaining events. Profiles and aliases whose context has no events left are removed. A later resend of a deleted event ID is acknowledged as a duplicate and not stored. Monthly quota already used is not refunded. The deletion is recorded in the project's deletion log without the event payload.";
productAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/events/{eventId}`,
		description: deletionDescription,
		request: {
			params: params.extend({ eventId: z.string().min(1).max(128) }),
			body: jsonBody(confirmation),
		},
		responses: response(deletionResult),
	}),
	async (c) => {
		const { projectId, eventId } = c.req.valid("param");
		const user = await authorizeDeletion(c, projectId);
		return c.json({
			success: true,
			...(await deleteAnalyticsEvents(projectId, user.id, { eventId })),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/events`,
		description: `Delete every event the explorer lists for this window and optional event name. expectedCount must equal the number of matching events, otherwise nothing is deleted (409). At most 50,000 events. ${deletionDescription}`,
		request: {
			params,
			body: jsonBody(
				z
					.object({
						confirmation: z.literal("DELETE"),
						start: z.iso.datetime({ offset: true }),
						end: z.iso.datetime({ offset: true }),
						name: z.string().min(1).max(64).optional(),
						expectedCount: z.number().int().min(1).max(MAX_BULK_DELETE),
					})
					.strict(),
			),
		},
		responses: response(deletionResult),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		const user = await authorizeDeletion(c, projectId);
		const { start, end, name, expectedCount } = c.req.valid("json");
		return c.json({
			success: true,
			...(await deleteAnalyticsEvents(projectId, user.id, {
				start,
				end,
				name,
				expectedCount,
			})),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/deletions`,
		description:
			"The 50 most recent event and revenue deletions: who, when, how many and which filter.",
		request: { params },
		responses: response(
			z.object({
				deletions: z.array(
					z.object({
						id: z.string(),
						userId: z.string(),
						kind: z.enum(["event", "revenue"]),
						filter: z.object({
							eventId: z.string().optional(),
							sourceId: z.string().optional(),
							name: z.string().optional(),
							currency: z.string().optional(),
							start: z.string().optional(),
							end: z.string().optional(),
						}),
						deleted: z.number(),
						createdAt: z.string(),
					}),
				),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		const deletions = await listAnalyticsDeletions(projectId);
		return c.json({
			deletions: deletions.map((entry) => ({
				...entry,
				createdAt: entry.createdAt.toISOString(),
			})),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/realtime`,
		request: { params },
		responses: response(pageSchema),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		const now = new Date();
		const events = await readAnalyticsEvents(
			projectId,
			new Date(now.getTime() - 300000),
			now,
			now,
		);
		return c.json({
			events: events.reverse().slice(0, 100).map(serialize),
			total: events.length,
			limit: 100,
			offset: 0,
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/export`,
		request: {
			params,
			query: z.object({
				...dateRange,
				limit: z.coerce.number().int().min(1).max(1000).default(1000),
			}),
		},
		responses: response(
			z.object({
				events: z.array(storedEventSchema),
				total: z.number(),
				truncated: z.boolean(),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		const q = c.req.valid("query");
		const events = await queryEvents(projectId, q);
		return c.json({
			events: events.slice(0, q.limit).map(serialize),
			total: events.length,
			truncated: events.length > q.limit,
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/catalog`,
		request: { params },
		responses: response(
			z.object({
				events: configInputSchema.shape.eventSchemas,
				dimensions: z.array(dimensionSchema),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		const config = await db.query.productAnalyticsConfig.findFirst({
			where: { projectId },
		});
		return c.json({
			events: config?.eventSchemas ?? [],
			dimensions: dimensionSchema.options,
		});
	},
);
const countSchema = z.object({
	events: z.number(),
	anonymousActors: z.number(),
	identifiedActors: z.number(),
	verifiedActors: z.number(),
});
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/overview`,
		request: { params, query: z.object(dateRange) },
		responses: response(
			countSchema.extend({
				browserEvents: z.number(),
				serverEvents: z.number(),
				timeSeries: z.array(countSchema.extend({ timestamp: z.string() })),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		const events = businessEvents(
			await queryEvents(projectId, c.req.valid("query")),
		);
		const buckets = new Map<string, AnalyticsEventRecord[]>();
		for (const event of events) {
			const h = event.occurredAt.toISOString().slice(0, 13) + ":00:00.000Z";
			const bucket = buckets.get(h) ?? [];
			bucket.push(event);
			buckets.set(h, bucket);
		}
		return c.json({
			events: events.length,
			...actorCounts(events),
			browserEvents: events.filter((e) => e.source === "browser").length,
			serverEvents: events.filter((e) => e.source === "server").length,
			timeSeries: [...buckets].map(([timestamp, bucket]) => ({
				timestamp,
				events: bucket.length,
				...actorCounts(bucket),
			})),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/dimensions`,
		request: {
			params,
			query: z.object({ ...dateRange, dimension: dimensionSchema }),
		},
		responses: response(
			z.object({
				dimension: dimensionSchema,
				values: z.array(countSchema.extend({ value: z.string() })),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		const q = c.req.valid("query");
		const events = businessEvents(await queryEvents(projectId, q));
		const values = new Map<string, AnalyticsEventRecord[]>();
		for (const event of events) {
			const value = event.dimensions[q.dimension];
			if (!value) {
				continue;
			}
			const bucket = values.get(value) ?? [];
			bucket.push(event);
			values.set(value, bucket);
		}
		return c.json({
			dimension: q.dimension,
			values: [...values]
				.map(([value, bucket]) => ({
					value,
					events: bucket.length,
					...actorCounts(bucket),
				}))
				.sort((a, b) => b.events - a.events)
				.slice(0, 200),
		});
	},
);
const knownBot = new RegExp(BOT_UA_PATTERN, "i");
/** Identify calls consume quota but are not business activity. */
function businessEvents(events: AnalyticsEventRecord[]) {
	return events.filter((e) => e.name !== IDENTIFY_EVENT);
}
/** Verified Auth actors, then unverified identified people, then contexts. */
function actorCounts(events: AnalyticsEventRecord[]) {
	return {
		anonymousActors: new Set(
			events.filter((e) => !e.actorId && !e.personId).map((e) => e.anonymousId),
		).size,
		identifiedActors: new Set(
			events.flatMap((e) => (!e.actorId && e.personId ? [e.personId] : [])),
		).size,
		verifiedActors: new Set(
			events.flatMap((e) => (e.actorId ? [e.actorId] : [])),
		).size,
	};
}

const personSchema = z.object({
	id: z.string(),
	projectId: z.string(),
	distinctId: z.string(),
	email: z.string().nullable(),
	organizationId: z.string().nullable(),
	assertion: z.enum(["browser", "server"]),
	firstSeenAt: z.string(),
	lastSeenAt: z.string(),
	expiresAt: z.string(),
});
const page = {
	offset: z.coerce.number().int().min(0).max(50000).default(0),
	limit: z.coerce.number().int().min(1).max(100).default(50),
};
const personId = z.string().regex(/^[a-f0-9]{64}$/);
const journeyQuery = z
	.object({
		...dateRange,
		...page,
		personId: personId.optional(),
		webEventId: z
			.uuid()
			.transform((value) => value.toLowerCase())
			.optional(),
	})
	.refine(
		(q) => Boolean(q.personId) !== Boolean(q.webEventId),
		"Choose one person or pageview",
	);
const webVisitSchema = z.object({
	eventId: z.string(),
	path: z.string(),
	occurredAt: z.string(),
	device: z.string(),
	browser: z.string(),
});
const journeySchema = z.object({
	person: personSchema
		.pick({
			id: true,
			distinctId: true,
			email: true,
			organizationId: true,
			assertion: true,
		})
		.nullable(),
	correlated: z.boolean(),
	hasMore: z.boolean(),
	product: z.array(storedEventSchema),
	web: z.array(webVisitSchema.extend({ sessionId: z.string() })),
	requests: z.array(
		z.object({
			id: z.string(),
			requestId: z.string().nullable(),
			traceId: z.string().nullable(),
			timestamp: z.string().nullable(),
			method: z.string().nullable(),
			path: z.string().nullable(),
			statusCode: z.number().nullable(),
			wallTime: z.number().nullable(),
		}),
	),
});
productAnalyticsRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/people/search`,
		request: {
			params,
			body: jsonBody(
				z
					.object({
						search: z.string().trim().min(1).max(254).optional(),
						email: z.string().trim().min(1).max(254).optional(),
						organizationId: z.string().trim().min(1).max(128).optional(),
						offset: z.number().int().min(0).max(50000).default(0),
						limit: z.number().int().min(1).max(100).default(50),
					})
					.strict(),
			),
		},
		responses: response(
			z.object({ people: z.array(personSchema), hasMore: z.boolean() }),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		await analyticsRateLimit(`people:${projectId}`, 30);
		const result = await analyticsPeople(projectId, c.req.valid("json"));
		return c.json({
			...result,
			people: result.people.map((person) => ({
				...person,
				firstSeenAt: person.firstSeenAt.toISOString(),
				lastSeenAt: person.lastSeenAt.toISOString(),
				expiresAt: person.expiresAt.toISOString(),
			})),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/people`,
		request: { params, body: jsonBody(confirmation) },
		responses: response(
			ok.extend({
				deletedPeople: z.number(),
				unlinkedPageviews: z.number(),
				unlinkedRequests: z.number(),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId, true);
		await analyticsRateLimit(`erase:${projectId}`, 30);
		return c.json({
			success: true,
			...(await eraseAnalyticsIdentityData(projectId)),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/people/{personId}`,
		request: {
			params: params.extend({ personId }),
			body: jsonBody(confirmation),
		},
		responses: response(
			ok.extend({
				deletedEvents: z.number(),
				unlinkedPageviews: z.number(),
				unlinkedRequests: z.number(),
			}),
		),
	}),
	async (c) => {
		const { projectId, personId: id } = c.req.valid("param");
		await authorize(c, projectId, true);
		await analyticsRateLimit(`erase:${projectId}`, 30);
		return c.json({
			success: true,
			...(await eraseAnalyticsPerson(projectId, id)),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/journey`,
		request: { params, query: journeyQuery },
		responses: response(journeySchema),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		await analyticsRateLimit(`journey:${projectId}`, 30);
		const result = await analyticsJourney(projectId, c.req.valid("query"));
		return c.json({
			...result,
			product: result.product.map(serialize),
			web: result.web.map((event) => ({
				eventId: event.eventId,
				path: event.path,
				occurredAt: event.occurredAt.toISOString(),
				sessionId: event.sessionId,
				device: event.device,
				browser: event.browser,
			})),
			requests: result.requests.map((request) => ({
				...request,
				timestamp: request.timestamp.toISOString(),
				path: request.path.split("?")[0] ?? null,
			})),
		});
	},
);
productAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/visits`,
		request: { params, query: z.object({ ...dateRange, ...page }) },
		responses: response(
			z.object({
				visits: z.array(webVisitSchema.extend({ correlated: z.boolean() })),
				hasMore: z.boolean(),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		assertVisitsAvailable(await authorize(c, projectId));
		await analyticsRateLimit(`visits:${projectId}`, 30);
		const result = await analyticsVisits(projectId, c.req.valid("query"));
		return c.json({
			...result,
			visits: result.visits.map((visit) => ({
				...visit,
				occurredAt: visit.occurredAt.toISOString(),
			})),
		});
	},
);
