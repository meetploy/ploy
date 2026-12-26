import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";

import { authorizeAnalyticsDeletion } from "@/lib/product-analytics-access.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertVisitsAvailable } from "@/lib/visits-available.js";

import {
	deleteAnalyticsEvents,
	MAX_BULK_DELETE,
} from "@meetploy/tools/product-analytics-deletion";
import {
	readRevenueEvents,
	summarizeRevenue,
} from "@meetploy/tools/product-analytics-revenue";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const productAnalyticsRevenueRoutes = new OpenAPIHono<ServerTypes>();
productAnalyticsRevenueRoutes.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});
const prefix = "/{projectId}/product-analytics/revenue";
const params = z.object({ projectId: z.string().min(1).max(64) });
const confirmation = z.object({ confirmation: z.literal("DELETE") }).strict();
const query = z.object({
	start: z.iso.datetime({ offset: true }).optional(),
	end: z.iso.datetime({ offset: true }).optional(),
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
async function authorize(c: Context<ServerTypes>, projectId: string) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	assertVisitsAvailable(await verifyProjectAccess(user.id, projectId));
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
