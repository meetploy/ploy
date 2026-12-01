import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { requireOrgRoleForMutations } from "@/middleware/organization-role.js";

import { EmailDomainKind } from "@meetploy/db";
import {
	getDmarcReportOverview,
	lookupPublishedDmarc,
	setDmarcReportsEnabled,
} from "@meetploy/email";

import { assertMember, findDomain, requireUser } from "./email.js";

import type { ServerTypes } from "@/vars.js";
import type { EmailDomainRow } from "@meetploy/email";

export const emailDmarc = new OpenAPIHono<ServerTypes>();
emailDmarc.use("/:orgId/email/*", requireOrgRoleForMutations());

const failureReasonSchema = z.enum([
	"no_dkim",
	"dkim_failed",
	"dkim_not_aligned",
	"no_spf",
	"spf_failed",
	"spf_not_aligned",
	"forwarded",
]);

const sourceSchema = z.object({
	key: z.string(),
	name: z.string(),
	provider: z.string().nullable(),
	ips: z.array(z.string()),
	ipCount: z.number(),
	messages: z.number(),
	passing: z.number(),
	passRate: z.number(),
	dkimAligned: z.number(),
	spfAligned: z.number(),
	significant: z.boolean(),
	status: z.enum(["pass", "fail", "minor"]),
	reasons: z.array(
		z.object({
			reason: failureReasonSchema,
			messages: z.number(),
			domain: z.string().nullable(),
		}),
	),
	hints: z.array(z.string()),
});

const dmarcReportsSchema = z.object({
	/** Reports are collected for this domain. */
	enabled: z.boolean(),
	/** Ploy's report address for this domain. */
	address: z.string(),
	/** The exact `rua=` tag to add to the domain's DMARC record. */
	ruaTag: z.string(),
	/** DNS name authorizing the address for this domain (RFC 7489 7.1). */
	authorizationName: z.string(),
	published: z.object({
		/** The domain's DMARC record in public DNS; null when there is not exactly one. */
		record: z.string().nullable(),
		ruaPresent: z.boolean(),
	}),
	summary: z.object({
		windowDays: z.number(),
		firstReportAt: z.date().nullable(),
		lastReportAt: z.date().nullable(),
		reports: z.number(),
		reporters: z.array(z.string()),
		messages: z.number(),
		passing: z.number(),
		passRate: z.number().nullable(),
		dispositions: z.object({
			none: z.number(),
			quarantine: z.number(),
			reject: z.number(),
		}),
		publishedPolicy: z.string().nullable(),
		sources: z.array(sourceSchema),
		readiness: z.object({
			verdict: z.enum(["enforced", "ready", "not_ready", "insufficient_data"]),
			daysCovered: z.number(),
			messages: z.number(),
			minDays: z.number(),
			minMessages: z.number(),
			issues: z.array(z.string()),
		}),
	}),
	recentReports: z.array(
		z.object({
			id: z.string(),
			reporterOrg: z.string(),
			reportId: z.string(),
			beginAt: z.date(),
			endAt: z.date(),
			messages: z.number(),
			passing: z.number(),
		}),
	),
	lastFailure: z.object({ receivedAt: z.date(), error: z.string() }).nullable(),
});

const params = z.object({ orgId: z.string(), domainId: z.string() });

function assertCustom(row: EmailDomainRow) {
	if (row.kind !== EmailDomainKind.CUSTOM) {
		throw new HTTPException(400, {
			message:
				"DMARC reports are collected for custom domains. The ploy.email domain is covered by Ploy's own reject policy.",
		});
	}
}

async function overview(row: EmailDomainRow, days: number) {
	const [reports, published] = await Promise.all([
		getDmarcReportOverview(row, days),
		lookupPublishedDmarc(row),
	]);
	return { ...reports, published };
}

const getReportsRoute = createRoute({
	method: "get",
	path: "/{orgId}/email/domains/{domainId}/dmarc/reports",
	request: {
		params,
		query: z.object({
			days: z.coerce.number().int().min(1).max(90).default(30),
		}),
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ reports: dmarcReportsSchema }),
				},
			},
			description:
				"DMARC aggregate reports of a custom domain: volume, pass rate, sending sources and whether p=reject is safe.",
		},
	},
});

emailDmarc.openapi(getReportsRoute, async (c) => {
	const user = requireUser(c.get("user"));
	const { orgId, domainId } = c.req.valid("param");
	const { days } = c.req.valid("query");
	await assertMember(user.id, orgId);
	const row = await findDomain(orgId, domainId);
	assertCustom(row);
	return c.json({ reports: await overview(row, days) }, 200);
});

const updateReportsRoute = createRoute({
	method: "patch",
	path: "/{orgId}/email/domains/{domainId}/dmarc/reports",
	request: {
		params,
		body: {
			content: {
				"application/json": {
					schema: z.object({ enabled: z.boolean() }),
				},
			},
		},
	},
	responses: {
		200: {
			content: {
				"application/json": {
					schema: z.object({ reports: dmarcReportsSchema }),
				},
			},
			description: "DMARC report collection turned on or off.",
		},
	},
});

emailDmarc.openapi(updateReportsRoute, async (c) => {
	const { orgId, domainId } = c.req.valid("param");
	const { enabled } = c.req.valid("json");
	const row = await findDomain(orgId, domainId);
	assertCustom(row);
	const updated = await setDmarcReportsEnabled(row, enabled);
	return c.json({ reports: await overview(updated, 30) }, 200);
});

export default emailDmarc;
