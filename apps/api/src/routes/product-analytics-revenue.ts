import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";

import { authorizeAnalyticsDeletion } from "@/lib/product-analytics-access.js";
import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db } from "@meetploy/db";
import {
	deleteRevenueFacts,
	MAX_BULK_DELETE,
} from "@meetploy/tools/product-analytics-deletion";
import {
	changeRevenueSource,
	createRevenueSource,
	ingestRevenueFact,
	MAX_REVENUE_BYTES,
	readRevenueFacts,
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
			"Vendor-neutral bridge. Your server must verify the upstream provider before signing the normalized fact. Not a direct payment-provider webhook adapter. Sign HMAC-SHA256(secret, timestamp + '.' + exact UTF-8 body). Timestamp is Unix seconds, maximum skew 5 minutes. Headers: X-Ploy-Revenue-Source, X-Ploy-Revenue-Timestamp, X-Ploy-Revenue-Signature (lowercase hex). Body: eventId/reference opaque non-PII IDs, kind purchase|refund|subscription, occurredAt UTC ISO timestamp, currency ISO4217, amountMinor positive integer for purchase/refund; subscription amountMinor=0 and subscriptionStatus active|paused|canceled. Unknown keys including project/user claims rejected.",
		responses: {
			202: {
				description: "Durably committed to inbox and outbox",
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
	lawfulBasisAcknowledgedAt: z.string(),
});
const currencySchema = z.object({
	currency: z.string(),
	purchases: z.number(),
	refunds: z.number(),
	purchasesMinor: z.string(),
	refundsMinor: z.string(),
	netMinor: z.string(),
	subscriptionEvents: z.number(),
	mrrMinor: z.null(),
});
const factSchema = z.object({
	sourceId: z.string(),
	eventId: z.string(),
	kind: z.enum(["purchase", "refund", "subscription"]),
	occurredAt: z.string(),
	receivedAt: z.string(),
	currency: z.string(),
	amountMinor: z.number(),
	referenceHash: z.string(),
	subscriptionStatus: z.enum(["active", "paused", "canceled"]).nullable(),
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
				lawfulBasisAcknowledgedAt: true,
			},
			orderBy: { createdAt: "desc" },
			limit: 10,
		});
		return c.json({
			sources: sources.map((s) => ({
				...s,
				createdAt: s.createdAt.toISOString(),
				revokedAt: s.revokedAt?.toISOString() ?? null,
				lawfulBasisAcknowledgedAt: s.lawfulBasisAcknowledgedAt.toISOString(),
			})),
		});
	},
);
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "post",
		path: `${prefix}/sources`,
		request: {
			params,
			body: body(
				z
					.object({
						name: z.string().min(1).max(64),
						lawfulBasisAcknowledged: z.literal(true),
					})
					.strict(),
			),
		},
		responses: response(
			z.object({
				id: z.string(),
				name: z.string(),
				createdAt: z.string(),
				signingSecret: z.string(),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId, true);
		const source = await createRevenueSource(
			projectId,
			c.req.valid("json").name,
		);
		return c.json({ ...source, createdAt: source.createdAt.toISOString() });
	},
);
for (const action of ["rotate", "revoke", "delete"] as const) {
	productAnalyticsRevenueRoutes.openapi(
		createRoute({
			method: "post",
			path: `${prefix}/sources/{sourceId}/${action}`,
			request: { params: sourceParams, body: body(confirmation) },
			responses: response(
				z.object({
					success: z.boolean(),
					signingSecret: z.string().optional(),
				}),
			),
		}),
		async (c) => {
			const { projectId, sourceId } = c.req.valid("param");
			await authorize(c, projectId, true);
			return c.json(await changeRevenueSource(projectId, sourceId, action));
		},
	);
}
async function facts(projectId: string, q: { start?: string; end?: string }) {
	const end = q.end ? new Date(q.end) : new Date();
	return await readRevenueFacts(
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
				authoritative: z.literal(true),
				adapter: z.literal("signed_bridge"),
				mrrAvailable: z.literal(false),
			}),
		),
	}),
	async (c) => {
		const { projectId } = c.req.valid("param");
		await authorize(c, projectId);
		return c.json({
			currencies: summarizeRevenue(
				await facts(projectId, c.req.valid("query")),
			),
			authoritative: true as const,
			adapter: "signed_bridge" as const,
			mrrAvailable: false as const,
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
				events: z.array(factSchema),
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
		const events = (await facts(projectId, q)).filter(
			(e) => !q.currency || e.currency === q.currency,
		);
		return c.json({
			events: events.slice(q.offset, q.offset + q.limit).map((e) => ({
				sourceId: e.sourceId,
				eventId: e.eventId,
				kind: e.kind,
				occurredAt: e.occurredAt.toISOString(),
				receivedAt: e.receivedAt.toISOString(),
				currency: e.currency,
				amountMinor: e.amountMinor,
				referenceHash: e.referenceHash,
				subscriptionStatus: e.subscriptionStatus,
			})),
			total: events.length,
			limit: q.limit,
			offset: q.offset,
		});
	},
);
const deletionDescription =
	"Owners and admins only. Revenue totals are summed from the remaining facts. A later re-signed resend of a deleted fact is acknowledged as a duplicate and not stored. The deletion is recorded in the project's deletion log without the fact's amount or reference.";
const deleted = response(
	z.object({ success: z.boolean(), deleted: z.number() }),
);
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/events/{sourceId}/{eventId}`,
		description: deletionDescription,
		request: {
			params: sourceParams.extend({ eventId: z.string().min(1).max(128) }),
			body: body(confirmation),
		},
		responses: deleted,
	}),
	async (c) => {
		const { projectId, sourceId, eventId } = c.req.valid("param");
		const user = await authorizeAnalyticsDeletion(c, projectId);
		return c.json({
			success: true,
			...(await deleteRevenueFacts(projectId, user.id, { sourceId, eventId })),
		});
	},
);
productAnalyticsRevenueRoutes.openapi(
	createRoute({
		method: "delete",
		path: `${prefix}/events`,
		description: `Delete every fact the ledger lists for this window and optional currency. expectedCount must equal the number of matching facts, otherwise nothing is deleted (409). ${deletionDescription}`,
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
		return c.json({
			success: true,
			...(await deleteRevenueFacts(projectId, user.id, {
				start,
				end,
				currency,
				expectedCount,
			})),
		});
	},
);
