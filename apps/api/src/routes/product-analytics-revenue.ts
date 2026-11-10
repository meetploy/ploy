import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { authorizeAnalyticsDeletion } from "@/lib/product-analytics-access.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db } from "@meetploy/db";
import {
	deleteAnalyticsEvents,
	MAX_BULK_DELETE,
} from "@meetploy/tools/product-analytics-deletion";
import {
	changeRevenueSource,
	ingestRevenueFact,
	MAX_REVENUE_BYTES,
	readRevenueEvents,
	summarizeRevenue,
} from "@meetploy/tools/product-analytics-revenue";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const productAnalyticsRevenueIngest = new OpenAPIHono<ServerTypes>();
productAnalyticsRevenueIngest.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
productAnalyticsRevenueIngest.use(
	"/ingest",
	bodyLimit({
		maxSize: MAX_REVENUE_BYTES,
		onError: () => {
			throw new HTTPException(413, { message: "Revenue fact exceeds 4 KiB" });
		},
	}),
);
// Raw bytes must be authenticated before parsing; do not attach a JSON body validator.
productAnalyticsRevenueIngest.openapi(
	createRoute({
		method: "post",
		path: "/ingest",
		description:
			"Deprecated: send revenue on server events instead (the revenue field of an event sent with a server key). Stores each fact as a $purchase or $refund server event. Your server must verify the upstream provider before signing the normalized fact. Not a direct payment-provider webhook adapter. Sign HMAC-SHA256(secret, timestamp + '.' + exact UTF-8 body). Timestamp is Unix seconds, maximum skew 5 minutes. Headers: X-Ploy-Revenue-Source, X-Ploy-Revenue-Timestamp, X-Ploy-Revenue-Signature (lowercase hex). Body: eventId/reference opaque non-PII IDs, kind purchase|refund|subscription, occurredAt UTC ISO timestamp, currency ISO4217, amountMinor positive integer for purchase/refund; subscription amountMinor=0 and subscriptionStatus active|paused|canceled. Unknown keys including project/user claims rejected.",
		responses: {
			202: {
				description: "Stored as a server event",
				content: {
					"application/json": {
						schema: z.object({ accepted: z.boolean(), duplicate: z.boolean() }),
					},
				},
			},
		},
	}),
	async (c) => {
		const source = c.req.header("X-Ploy-Revenue-Source") ?? "";
		const timestamp = c.req.header("X-Ploy-Revenue-Timestamp") ?? "";
		const signature = c.req.header("X-Ploy-Revenue-Signature") ?? "";
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(source)) {
			throw new HTTPException(401, { message: "Revenue source required" });
		}
		return c.json(
			await ingestRevenueFact(source, timestamp, signature, await c.req.text()),
			202,
		);
	},
);
export const productAnalyticsRevenueRoutes = new OpenAPIHono<ServerTypes>();
productAnalyticsRevenueRoutes.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
const prefix = "/{projectId}/product-analytics/revenue";
const params = z.object({ projectId: z.string().min(1).max(64) });
const sourceParams = params.extend({ sourceId: z.string().min(1).max(64) });
const confirmation = z.object({ confirmation: z.literal("DELETE") }).strict();
const query = z.object({
	start: z.iso.datetime({ offset: true }).optional(),
	end: z.iso.datetime({ offset: true }).optional(),
});
const sourceSchema = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: z.string(),
	revokedAt: z.string().nullable(),
});
const currencySchema = z.object({
	currency: z.string(),
	purchases: z.number(),
	refunds: z.number(),
	purchasesMinor: z.string(),
	refundsMinor: z.string(),
	netMinor: z.string(),
});
const revenueEventSchema = z.object({
	eventId: z.string(),
	name: z.string(),
	occurredAt: z.string(),
	receivedAt: z.string(),
	currency: z.string(),
	amountMinor: z.number(),
});
const response = <T extends z.ZodType>(schema: T) => ({
	200: {
		description: "Revenue response",
		content: { "application/json": { schema } },
	},
});
const body = <T extends z.ZodType>(schema: T) => ({
	required: true,
	content: { "application/json": { schema } },
});
async function authorize(
	c: Context<ServerTypes>,
	projectId: string,
	manage = false,
) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const project = await verifyProjectAccess(user.id, projectId);
	if (manage) {
		await assertOrganizationManager(user.id, project.organizationId);
	}
}
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/sources`,
		request: { params },
		responses: response(z.object({ sources: z.array(sourceSchema) })),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		const sources = await db.query.productAnalyticsRevenueSource.findMany({
			where: { projectId },
			columns: {
				id: true,
				name: true,
				createdAt: true,
				revokedAt: true,
			},
			orderBy: { createdAt: "desc" },
			limit: 10,
		});
		return c.json({
			sources: sources.map((s) => ({
				...s,
				createdAt: s.createdAt.toISOString(),
				revokedAt: s.revokedAt?.toISOString() ?? null,
			})),
		});
	},
);
for (const action of ["revoke", "delete"] as const) {
	productAnalyticsRevenueRoutes.openapi(
		createRoute({
			method: "post",
			path: `${prefix}/sources/{sourceId}/${action}`,
			request: { params: sourceParams, body: body(confirmation) },
			responses: response(z.object({ success: z.boolean() })),
		}),
		async (c) => {
			const { projectId, sourceId } = c.req.valid("param");
			await authorize(c, projectId, true);
			return c.json(await changeRevenueSource(projectId, sourceId, action));
		},
	);
}
async function revenueEvents(
	projectId: string,
	q: { start?: string; end?: string },
) {
	const end = q.end ? new Date(q.end) : new Date();
	return await readRevenueEvents(
		projectId,
		q.start ? new Date(q.start) : new Date(end.getTime() - 7 * 86400000),
		end,
	);
}
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/overview`,
		request: { params, query },
		responses: response(
			z.object({
				currencies: z.array(currencySchema),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		return c.json({
			currencies: summarizeRevenue(
				await revenueEvents(projectId, c.req.valid("query")),
			),
		});
	},
);
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "get",
		path: `${prefix}/events`,
		request: {
			params,
			query: query.extend({
				limit: z.coerce.number().int().min(1).max(100).default(100),
				offset: z.coerce.number().int().min(0).max(5000).default(0),
				currency: z.string().length(3).optional(),
			}),
		},
		responses: response(
			z.object({
				events: z.array(revenueEventSchema),
				total: z.number(),
				limit: z.number(),
				offset: z.number(),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		const q = c.req.valid("query");
		const events = (await revenueEvents(projectId, q)).filter(
			(e) => !q.currency || e.currency === q.currency,
		);
		return c.json({
			events: events.slice(q.offset, q.offset + q.limit).map((e) => ({
				eventId: e.eventId,
				name: e.name,
				occurredAt: e.occurredAt.toISOString(),
				receivedAt: e.receivedAt.toISOString(),
				currency: e.currency,
				amountMinor: e.amountMinor,
			})),
			total: events.length,
			limit: q.limit,
			offset: q.offset,
		});
	},
);
const deletionDescription =
	"Owners and admins only. Revenue totals are summed from the remaining events. A later resend of a deleted event is acknowledged as a duplicate and not stored. The deletion is recorded in the project's deletion log without the event's amount.";
const deleted = response(
	z.object({ success: z.boolean(), deleted: z.number() }),
);
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/events/{eventId}`,
		description: deletionDescription,
		request: {
			params: params.extend({ eventId: z.string().min(1).max(128) }),
			body: body(confirmation),
		},
		responses: deleted,
	}),
	async (c) => {
		const { projectId, eventId } = c.req.valid("param");
		const user = await authorizeAnalyticsDeletion(c, projectId);
		const { deleted } = await deleteAnalyticsEvents(projectId, user.id, {
			eventId,
			revenue: true,
		});
		return c.json({ success: true, deleted });
	},
);
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/events`,
		description: `Delete every revenue event the ledger lists for this window and optional currency. expectedCount must equal the number of matching events, otherwise nothing is deleted (409). ${deletionDescription}`,
		request: {
			params,
			body: body(
				z
					.object({
						confirmation: z.literal("DELETE"),
						start: z.iso.datetime({ offset: true }),
						end: z.iso.datetime({ offset: true }),
						currency: z.string().length(3).optional(),
						expectedCount: z.number().int().min(1).max(MAX_BULK_DELETE),
					})
					.strict(),
			),
		},
		responses: deleted,
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		const user = await authorizeAnalyticsDeletion(c, projectId);
		const { start, end, currency, expectedCount } = c.req.valid("json");
		const { deleted } = await deleteAnalyticsEvents(projectId, user.id, {
			start,
			end,
			currency,
			expectedCount,
			revenue: true,
		});
		return c.json({ success: true, deleted });
	},
);
