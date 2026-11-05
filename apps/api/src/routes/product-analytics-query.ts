import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { boundedAnalyticsBody } from "@/lib/product-analytics-body.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import {
	IDENTIFY_EVENT,
	readAnalyticsEvents,
} from "@/services/product-analytics.js";

import {
	computeBreakdown,
	computeCohort,
	computeFunnel,
	computeRetention,
} from "@meetploy/analytics/engine";
import { db } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";
import type { EventHistory } from "@meetploy/analytics/engine";

export const productAnalyticsQueryRoutes = new OpenAPIHono<ServerTypes>();
productAnalyticsQueryRoutes.use("*", boundedAnalyticsBody(16384));
const params = z.object({ projectId: z.string().min(1).max(64) });
const scalar = z.union([
	z.string().max(256),
	z.number().finite(),
	z.boolean(),
	z.null(),
]);
const property = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/);
const filter = z
	.object({
		property,
		op: z.enum(["eq", "neq", "in", "exists", "gt", "gte", "lt", "lte"]),
		value: z.union([scalar, z.array(scalar).max(100)]).optional(),
	})
	.strict();
const selector = z
	.object({
		name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
		filters: z.array(filter).max(20).optional(),
	})
	.strict();
const range = {
	from: z.iso.datetime({ offset: true }),
	to: z.iso.datetime({ offset: true }),
};
const funnel = z
	.object({
		...range,
		steps: z.array(selector).min(1).max(20),
		conversionWindowMs: z
			.number()
			.int()
			.min(1)
			.max(7 * 86400000),
	})
	.strict();
const retention = z
	.object({
		...range,
		entry: selector,
		returning: selector,
		interval: z.enum(["day", "week", "month"]),
		periods: z.number().int().min(1).max(30),
	})
	.strict();
const eventDefinition = z
	.object({
		op: z.literal("event"),
		event: selector,
		minCount: z.number().int().min(0).max(50000).optional(),
		maxCount: z.number().int().min(0).max(50000).optional(),
	})
	.strict();
const cohortDefinition = z.union([
	eventDefinition,
	z
		.object({
			op: z.enum(["and", "or"]),
			conditions: z.array(eventDefinition).min(1).max(16),
		})
		.strict(),
]);
const cohort = z.object({ ...range, definition: cohortDefinition }).strict();
const breakdown = z
	.object({
		...range,
		event: selector,
		groupBy: z.array(property).max(3),
		sumProperty: property.optional(),
	})
	.strict();
const prefix = "/{projectId}/product-analytics/query";
const exact = z.literal(true);
const funnelResult = z.object({
	actors: z.number(),
	steps: z.array(
		z.object({
			name: z.string(),
			actors: z.number(),
			conversionRate: z.number(),
		}),
	),
	window: z.object({ from: z.string(), to: z.string() }),
	exact,
});
const retentionResult = z.object({
	timezone: z.literal("UTC"),
	interval: z.enum(["day", "week", "month"]),
	cohorts: z.array(
		z.object({
			date: z.string(),
			size: z.number(),
			periods: z.array(
				z.object({
					period: z.number(),
					actors: z.number().nullable(),
					rate: z.number().nullable(),
				}),
			),
		}),
	),
	exact,
});
const cohortResult = z.object({
	actorIds: z.array(z.string()),
	actors: z.number(),
	truncated: z.boolean(),
	exact,
});
const breakdownResult = z.object({
	groups: z.array(
		z.object({
			values: z.array(scalar),
			events: z.number(),
			actors: z.number(),
			sum: z.number().optional(),
		}),
	),
	exact,
});
const body = <T extends z.ZodType>(schema: T) => ({
	required: true,
	content: { "application/json": { schema } },
});
const responses = <T extends z.ZodType>(schema: T) => ({
	200: {
		description:
			"Exact bounded query of stored anonymous events, not verified users or delivery completeness",
		content: { "application/json": { schema } },
	},
});
async function history(
	userId: string,
	projectId: string,
	from: string,
	to: string,
	observationEnd: string,
) {
	const project = await verifyProjectAccess(userId, projectId);
	const now = new Date();
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
	});
	const oldest = now.getTime() - (config?.retentionDays ?? 30) * 86400000;
	if (
		Date.parse(from) < oldest ||
		Date.parse(to) > now.getTime() ||
		Date.parse(observationEnd) > now.getTime() ||
		Date.parse(from) >= Date.parse(to)
	) {
		throw new HTTPException(400, {
			message:
				"Exact query must fit retained history and completed observation time",
		});
	}
	const events = await readAnalyticsEvents(
		projectId,
		new Date(from),
		new Date(observationEnd),
		now,
	);
	const history: EventHistory = {
		from,
		to: observationEnd,
		complete: true,
		sampled: false,
		events: events
			.filter((e) => e.name !== IDENTIFY_EVENT)
			.map((e) => ({
				id: e.eventId,
				organizationId: project.organizationId,
				projectId,
				actorId: e.actorId
					? `actor:${e.actorId}`
					: e.personId
						? `person:${e.personId}`
						: `anon:${e.anonymousId}`,
				name: e.name,
				timestamp: e.occurredAt.toISOString(),
				properties: e.properties,
			})),
	};
	return { history, organizationId: project.organizationId, projectId };
}
function evaluate<T>(fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		if (error instanceof HTTPException) {
			throw error;
		}
		throw new HTTPException(400, {
			message:
				error instanceof Error ? error.message : "Invalid analytics query",
		});
	}
}
productAnalyticsQueryRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/funnel`,
		request: { params, body: body(funnel) },
		responses: responses(funnelResult),
	}),
	async (c) => {
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const { projectId } = c.req.valid("param");
		const q = c.req.valid("json");
		const observationEnd = new Date(
			Date.parse(q.to) + q.conversionWindowMs,
		).toISOString();
		const h = await history(user.id, projectId, q.from, q.to, observationEnd);
		return c.json(
			evaluate(() =>
				computeFunnel(h.history, {
					...q,
					organizationId: h.organizationId,
					projectId,
				}),
			),
		);
	},
);
productAnalyticsQueryRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/retention`,
		request: { params, body: body(retention) },
		responses: responses(retentionResult),
	}),
	async (c) => {
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const { projectId } = c.req.valid("param");
		const q = c.req.valid("json");
		const h = await history(
			user.id,
			projectId,
			q.from,
			q.to,
			new Date().toISOString(),
		);
		return c.json(
			evaluate(() =>
				computeRetention(h.history, {
					...q,
					organizationId: h.organizationId,
					projectId,
				}),
			),
		);
	},
);
productAnalyticsQueryRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/cohort`,
		request: { params, body: body(cohort) },
		responses: responses(cohortResult),
	}),
	async (c) => {
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const { projectId } = c.req.valid("param");
		const q = c.req.valid("json");
		const h = await history(user.id, projectId, q.from, q.to, q.to);
		const result = evaluate(() =>
			computeCohort(h.history, {
				...q,
				organizationId: h.organizationId,
				projectId,
			}),
		);
		return c.json({
			...result,
			actorIds: result.actorIds.slice(0, 100),
			truncated: result.actorIds.length > 100,
		});
	},
);
productAnalyticsQueryRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/breakdown`,
		request: { params, body: body(breakdown) },
		responses: responses(breakdownResult),
	}),
	async (c) => {
		const user = c.get("user");
		if (!user) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}
		const { projectId } = c.req.valid("param");
		const q = c.req.valid("json");
		const h = await history(user.id, projectId, q.from, q.to, q.to);
		const result = evaluate(() =>
			computeBreakdown(h.history, {
				...q,
				organizationId: h.organizationId,
				projectId,
			}),
		);
		if (result.groups.length > 200) {
			throw new HTTPException(413, {
				message: "Breakdown exceeds 200 groups; narrow the query",
			});
		}
		return c.json(result);
	},
);
