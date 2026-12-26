import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertVisitsAvailable } from "@/lib/visits-available.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { db } from "@meetploy/db";
import { resolveLogRetentionDays, webAnalyticsSnippet } from "@meetploy/shared";
import {
	deleteWebAnalyticsData,
	saveWebAnalyticsSite,
	WEB_ANALYTICS_DIMENSIONS,
	webAnalyticsBreakdown,
	webAnalyticsSummary,
} from "@meetploy/tools/web-analytics";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

export const webAnalyticsRoutes = new OpenAPIHono<ServerTypes>();

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_MS = 92 * DAY_MS;
const PRESETS = {
	"6h": DAY_MS / 4,
	"24h": DAY_MS,
	"7d": 7 * DAY_MS,
	"30d": 30 * DAY_MS,
};

const params = z.object({ id: z.string().min(1).max(64) });
const rangeQuery = {
	timeRange: z.enum(["6h", "24h", "7d", "30d"]).default("24h"),
	start: z.iso.datetime({ offset: true }).optional(),
	end: z.iso.datetime({ offset: true }).optional(),
};

const configSchema = z
	.object({
		enabled: z.boolean(),
		autoInject: z.boolean(),
		siteToken: z.string().nullable(),
		snippet: z.string().nullable(),
	})
	.openapi("WebAnalyticsConfig");

const summarySchema = z
	.object({
		from: z.string(),
		to: z.string(),
		bucket: z.enum(["hour", "day"]),
		pageviews: z.number(),
		visitors: z
			.number()
			.describe(
				"Estimated visitors: distinct daily, site-scoped visitor hashes with a pageview in the range. Not verified people.",
			),
		sessions: z
			.number()
			.describe("Sessions that started in the range (30 minutes idle)."),
		bounces: z.number(),
		bounceRate: z.number().nullable(),
		pagesPerSession: z.number().nullable(),
		avgSessionDurationMs: z.number().nullable(),
		series: z.array(
			z.object({
				start: z.string(),
				pageviews: z.number(),
				visitors: z.number(),
				sessions: z.number(),
			}),
		),
	})
	.openapi("WebAnalyticsSummary");

const breakdownSchema = z
	.object({
		dimension: z.enum(WEB_ANALYTICS_DIMENSIONS),
		rows: z.array(
			z.object({
				key: z.string().nullable(),
				count: z.number(),
				visitors: z.number().nullable(),
			}),
		),
	})
	.openapi("WebAnalyticsBreakdown");

const json = <T extends z.ZodType>(schema: T, description: string) => ({
	200: { description, content: { "application/json": { schema } } },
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
	return project;
}

/** The organization's current retention window bounds every report. */
async function retentionCutoff(organizationId: string): Promise<Date> {
	const organization = await db.query.organization.findFirst({
		where: { id: organizationId },
		columns: { plan: true, logRetentionDays: true },
	});
	const days = resolveLogRetentionDays(
		organization?.plan,
		organization?.logRetentionDays,
	);
	return new Date(Date.now() - days * DAY_MS);
}

function resolveRange(query: {
	timeRange: keyof typeof PRESETS;
	start?: string;
	end?: string;
}) {
	const to = query.end ? new Date(query.end) : new Date();
	const from = query.start
		? new Date(query.start)
		: new Date(to.getTime() - PRESETS[query.timeRange]);
	const span = to.getTime() - from.getTime();
	if (!(span > 0) || span > MAX_RANGE_MS) {
		throw new HTTPException(400, {
			message: "The range must be positive and at most 92 days",
		});
	}
	return { from, to, bucket: span <= 2 * DAY_MS ? "hour" : "day" } as const;
}

function serializeConfig(
	site: { enabled: boolean; autoInject: boolean; siteToken: string } | null,
) {
	return {
		enabled: site?.enabled ?? false,
		autoInject: site?.autoInject ?? true,
		siteToken: site?.siteToken ?? null,
		snippet: site ? webAnalyticsSnippet(site.siteToken) : null,
	};
}

webAnalyticsRoutes.use("/:id/web-analytics/*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});

webAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{id}/web-analytics/config",
		request: { params },
		responses: json(configSchema, "Web analytics settings"),
	}),
	async (c) => {
		const { id } = c.req.valid("param");
		await authorize(c, id);
		const site = await db.query.webAnalyticsSite.findFirst({
			where: { projectId: id },
			columns: { enabled: true, autoInject: true, siteToken: true },
		});
		return c.json(serializeConfig(site ?? null), 200);
	},
);

webAnalyticsRoutes.openapi(
	createRoute({
		method: "put",
		path: "/{id}/web-analytics/config",
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z
							.object({ enabled: z.boolean(), autoInject: z.boolean() })
							.strict(),
					},
				},
			},
		},
		responses: json(configSchema, "Updated web analytics settings"),
	}),
	async (c) => {
		const { id } = c.req.valid("param");
		await authorize(c, id, true);
		const site = await saveWebAnalyticsSite(id, c.req.valid("json"));
		return c.json(serializeConfig(site ?? null), 200);
	},
);

webAnalyticsRoutes.openapi(
	createRoute({
		method: "delete",
		path: "/{id}/web-analytics/data",
		request: {
			params,
			body: {
				required: true,
				content: {
					"application/json": {
						schema: z.object({ confirmation: z.literal("DELETE") }).strict(),
					},
				},
			},
		},
		responses: json(
			z.object({ success: z.boolean() }),
			"Web analytics disabled and its data deleted",
		),
	}),
	async (c) => {
		const { id } = c.req.valid("param");
		await authorize(c, id, true);
		await deleteWebAnalyticsData(id);
		return c.json({ success: true }, 200);
	},
);

webAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{id}/web-analytics/summary",
		request: { params, query: z.object(rangeQuery) },
		responses: json(summarySchema, "Web analytics totals and time series"),
	}),
	async (c) => {
		const { id } = c.req.valid("param");
		const project = await authorize(c, id);
		assertVisitsAvailable(project);
		const range = resolveRange(c.req.valid("query"));
		const summary = await webAnalyticsSummary(id, {
			...range,
			notBefore: await retentionCutoff(project.organizationId),
		});
		return c.json(
			{
				from: range.from.toISOString(),
				to: range.to.toISOString(),
				bucket: range.bucket,
				...summary,
			},
			200,
		);
	},
);

webAnalyticsRoutes.openapi(
	createRoute({
		method: "get",
		path: "/{id}/web-analytics/breakdown",
		request: {
			params,
			query: z.object({
				...rangeQuery,
				dimension: z.enum(WEB_ANALYTICS_DIMENSIONS),
				limit: z.coerce.number().int().min(1).max(50).default(10),
			}),
		},
		responses: json(breakdownSchema, "Top values of one dimension"),
	}),
	async (c) => {
		const { id } = c.req.valid("param");
		const project = await authorize(c, id);
		assertVisitsAvailable(project);
		const query = c.req.valid("query");
		const range = resolveRange(query);
		const rows = await webAnalyticsBreakdown(
			id,
			{
				...range,
				notBefore: await retentionCutoff(project.organizationId),
			},
			query.dimension,
			query.limit,
		);
		return c.json({ dimension: query.dimension, rows }, 200);
	},
);
