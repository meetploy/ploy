import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	OrganizationRole,
	tables,
} from "@meetploy/db";

import emailDmarc from "./email-dmarc.js";

import type { ServerTypes } from "@/vars.js";
import type * as Email from "@meetploy/email";

vi.mock("@meetploy/email", async (importOriginal) => {
	const actual = await importOriginal<typeof Email>();
	return {
		...actual,
		lookupPublishedDmarc: vi.fn(
			(row: { domain: string; dmarcReportToken: string }) => {
				const record = `v=DMARC1; p=none; rua=mailto:${actual.dmarcReportAddress(row)}`;
				return Promise.resolve({
					record,
					ruaPresent: actual.dmarcRecordHasRua(
						record,
						actual.dmarcReportAddress(row),
					),
				});
			},
		),
	};
});

const key = crypto.randomUUID().slice(0, 8);
const DAY = 24 * 60 * 60 * 1000;

const testApp = new OpenAPIHono<ServerTypes>();
testApp.onError((error, c) =>
	c.json(
		{ message: error.message },
		"status" in error ? (error.status as 400) : 500,
	),
);
testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id") ?? "";
	c.set("user", {
		id: userId,
		name: "DMARC test user",
		email: `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", emailDmarc);

function call(userId: string, method: string, path: string, body?: unknown) {
	return testApp.request(path, {
		method,
		headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

describe("DMARC report routes", () => {
	let ownerId: string;
	let viewerId: string;
	let outsiderId: string;
	let organizationId: string;
	let otherOrganizationId: string;
	let domainId: string;
	let platformDomainId: string;
	let foreignDomainId: string;
	let token: string;

	beforeAll(async () => {
		const [owner, viewer, outsider] = await db
			.insert(tables.user)
			.values([
				{ email: `dmarc-owner-${key}@example.com` },
				{ email: `dmarc-viewer-${key}@example.com` },
				{ email: `dmarc-outsider-${key}@example.com` },
			])
			.returning();
		ownerId = owner.id;
		viewerId = viewer.id;
		outsiderId = outsider.id;
		const [org, other] = await db
			.insert(tables.organization)
			.values([{ name: `DMARC Routes ${key}` }, { name: `DMARC Other ${key}` }])
			.returning();
		organizationId = org.id;
		otherOrganizationId = other.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: viewerId, organizationId, role: OrganizationRole.VIEWER },
			{
				userId: outsiderId,
				organizationId: otherOrganizationId,
				role: OrganizationRole.OWNER,
			},
		]);
		const [custom, platform, foreign] = await db
			.insert(tables.emailDomain)
			.values([
				{
					organizationId,
					domain: `dmarc-${key}.example.com`,
					kind: EmailDomainKind.CUSTOM,
					status: EmailDomainStatus.VERIFIED,
				},
				{
					organizationId,
					domain: `dmarc-${key}.ploy.email`,
					kind: EmailDomainKind.PLATFORM,
					status: EmailDomainStatus.VERIFIED,
				},
				{
					organizationId: otherOrganizationId,
					domain: `dmarc-other-${key}.example.com`,
					kind: EmailDomainKind.CUSTOM,
					status: EmailDomainStatus.VERIFIED,
				},
			])
			.returning();
		domainId = custom.id;
		platformDomainId = platform.id;
		foreignDomainId = foreign.id;
		token = custom.dmarcReportToken;

		const now = Date.now();
		await db.insert(tables.emailDmarcReport).values(
			Array.from({ length: 8 }, (_, index) => ({
				emailDomainId: domainId,
				reporterOrg: "google.com",
				reportId: `report-${index}`,
				beginAt: new Date(now - (index + 1) * DAY),
				endAt: new Date(now - index * DAY - 1000),
				policyDomain: custom.domain,
				policy: "none",
				messageCount: 20,
				passCount: 20,
				records: [
					{
						sourceIp: "54.240.8.1",
						ptr: "a8-1.smtp-out.amazonses.com",
						count: 20,
						disposition: "none" as const,
						dkim: "pass" as const,
						spf: "pass" as const,
						reasons: [],
						headerFrom: custom.domain,
						envelopeFrom: `bounce.${custom.domain}`,
						dkimResults: [
							{ domain: custom.domain, selector: "s1", result: "pass" },
						],
						spfResults: [],
					},
				],
			})),
		);
	});

	afterAll(async () => {
		for (const id of [organizationId, otherOrganizationId]) {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, id));
		}
		for (const id of [ownerId, viewerId, outsiderId]) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
	});

	const path = (id: string) =>
		`/orgs/${organizationId}/email/domains/${id}/dmarc/reports`;

	test("members see the summary, readiness and the rua value", async () => {
		const response = await call(viewerId, "GET", path(domainId));
		expect(response.status).toBe(200);
		const { reports } = (await response.json()) as {
			reports: Record<string, unknown> & {
				summary: { readiness: { verdict: string }; messages: number };
			};
		};
		expect(reports).toMatchObject({
			enabled: true,
			address: `dmarc-${token}@in.ploy.email`,
			ruaTag: `rua=mailto:dmarc-${token}@in.ploy.email`,
			authorizationName: `dmarc-${key}.example.com._report._dmarc.in.ploy.email`,
			published: { ruaPresent: true },
		});
		expect(reports.summary.messages).toBe(160);
		expect(reports.summary.readiness.verdict).toBe("ready");

		const week = await call(viewerId, "GET", `${path(domainId)}?days=3`);
		const { reports: recent } = (await week.json()) as {
			reports: { summary: { readiness: { verdict: string } } };
		};
		expect(recent.summary.readiness.verdict).toBe("insufficient_data");
		expect(
			(await call(viewerId, "GET", `${path(domainId)}?days=91`)).status,
		).toBe(400);
	});

	test("hides other organizations' domains", async () => {
		expect((await call(outsiderId, "GET", path(domainId))).status).toBe(404);
		expect((await call(ownerId, "GET", path(foreignDomainId))).status).toBe(
			404,
		);
	});

	test("only covers custom domains", async () => {
		expect((await call(ownerId, "GET", path(platformDomainId))).status).toBe(
			400,
		);
	});

	test("owners turn collection off and on; viewers cannot", async () => {
		expect(
			(await call(viewerId, "PATCH", path(domainId), { enabled: false }))
				.status,
		).toBe(403);
		const off = await call(ownerId, "PATCH", path(domainId), {
			enabled: false,
		});
		expect(off.status).toBe(200);
		expect(await off.json()).toMatchObject({ reports: { enabled: false } });
		const row = await db.query.emailDomain.findFirst({
			where: { id: { eq: domainId } },
		});
		expect(row?.dmarcReportsEnabled).toBe(false);
		await call(ownerId, "PATCH", path(domainId), { enabled: true });
	});
});
