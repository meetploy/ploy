import { OpenAPIHono } from "@hono/zod-openapi";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	inArray,
	OrganizationRole,
	tables,
} from "@meetploy/db";
import {
	dmarcReportAddress,
	EmailError,
	managedDmarcRecord,
} from "@meetploy/email";

import adminEmail from "./admin-email.js";
import email from "./email.js";

import type { ServerTypes } from "@/vars.js";

const key = crypto.randomUUID().slice(0, 8);
const ADMIN_EMAIL = `email-platform-admin-${key}@example.com`;

const testApp = new OpenAPIHono<ServerTypes>();
testApp.onError((error, c) =>
	error instanceof EmailError
		? c.json({ code: error.code }, error.status as 400)
		: c.json(
				{ message: error.message },
				"status" in error ? (error.status as 400) : 500,
			),
);
testApp.use("/*", async (c, next) => {
	const userId = c.req.header("x-test-user-id");
	if (!userId) {
		throw new Error("Missing test user id");
	}
	const user = await db.query.user.findFirst({ where: { id: { eq: userId } } });
	c.set("user", {
		id: userId,
		name: "Email test user",
		email: user?.email ?? `${userId}@example.com`,
		emailVerified: true,
		createdAt: new Date(),
		updatedAt: new Date(),
		image: null,
	});
	c.set("session", null);
	await next();
});
testApp.route("/orgs", email);
testApp.route("/admin", adminEmail);

function call(userId: string, method: string, path: string, body?: unknown) {
	return testApp.request(path, {
		method,
		headers: { "x-test-user-id": userId, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

describe("email access", () => {
	let ownerId: string;
	let viewerId: string;
	let platformAdminId: string;
	let organizationId: string;

	beforeAll(async () => {
		vi.stubEnv("ADMIN_FULL_ACCESS_EMAILS", ADMIN_EMAIL);
		const [owner, viewer, platformAdmin] = await db
			.insert(tables.user)
			.values([
				{ email: `email-owner-${key}@example.com` },
				{ email: `email-viewer-${key}@example.com` },
				{ email: ADMIN_EMAIL },
			])
			.returning();
		ownerId = owner.id;
		viewerId = viewer.id;
		platformAdminId = platformAdmin.id;

		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Email Routes ${key}` })
			.returning();
		organizationId = org.id;
		vi.stubEnv("EMAIL_RECEIVE_ONLY_ORGANIZATIONS", organizationId);
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: viewerId, organizationId, role: OrganizationRole.VIEWER },
		]);
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
		for (const id of [ownerId, viewerId, platformAdminId]) {
			await db.delete(tables.user).where(eq(tables.user.id, id));
		}
	});

	const useCase = "Sign-up verification and password reset emails.";

	test("only platform admins can raise the organization-wide daily budget", async () => {
		await db.insert(tables.emailAccess).values({ organizationId, useCase });
		const path = `/admin/email/access/${organizationId}/limits`;
		for (const userId of [ownerId, viewerId]) {
			expect(
				(await call(userId, "PATCH", path, { organizationDailyLimit: 1000 }))
					.status,
			).toBe(403);
		}
		const access = await db.query.emailAccess.findFirst({
			where: { organizationId },
		});
		expect(access?.organizationDailyLimit).toBe(100);
		for (const organizationDailyLimit of [0, -1, 1.5, 1_000_001]) {
			expect(
				(await call(platformAdminId, "PATCH", path, { organizationDailyLimit }))
					.status,
			).toBe(400);
		}
		const updated = await call(platformAdminId, "PATCH", path, {
			organizationDailyLimit: 200,
		});
		expect(updated.status).toBe(200);
		expect(await updated.json()).toMatchObject({
			request: { organizationDailyLimit: 200 },
		});
	});

	test("only owners and admins can request access", async () => {
		const viewer = await call(
			viewerId,
			"POST",
			`/orgs/${organizationId}/email/access`,
			{ useCase },
		);
		expect(viewer.status).toBe(403);

		const owner = await call(
			ownerId,
			"POST",
			`/orgs/${organizationId}/email/access`,
			{ useCase },
		);
		expect(owner.status).toBe(200);
	});

	test("domains cannot be added before approval", async () => {
		const response = await call(
			ownerId,
			"POST",
			`/orgs/${organizationId}/email/domains`,
			{ domain: `mail-${key}.example.com` },
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ code: "access_not_approved" });
	});

	test("organization members cannot approve themselves", async () => {
		const response = await call(
			ownerId,
			"POST",
			`/admin/email/access/${organizationId}/approve`,
			{},
		);
		expect(response.status).toBe(403);
	});

	test("approval provisions the ploy.email domain and enables custom domains", async () => {
		const approve = await call(
			platformAdminId,
			"POST",
			`/admin/email/access/${organizationId}/approve`,
			{ subdomain: `routes-${key}` },
		);
		expect(approve.status).toBe(200);
		expect(await approve.json()).toMatchObject({
			request: {
				status: "approved",
				platformDomain: `routes-${key}.ploy.email`,
			},
		});

		const added = await call(
			ownerId,
			"POST",
			`/orgs/${organizationId}/email/domains`,
			{ domain: `Mail-${key}.Example.com` },
		);
		expect(added.status).toBe(201);

		const overview = await call(
			viewerId,
			"GET",
			`/orgs/${organizationId}/email`,
		);
		expect(overview.status).toBe(200);
		const body = (await overview.json()) as {
			access: { status: string };
			domains: { domain: string; kind: string; managedDns: boolean }[];
		};
		expect(body.access.status).toBe("approved");
		expect(body.domains.map((d) => [d.domain, d.kind, d.managedDns])).toEqual([
			[`routes-${key}.ploy.email`, "platform", true],
			[`mail-${key}.example.com`, "custom", false],
		]);
	});

	test("the overview returns stored DNS checks of the current records", async () => {
		const domain = `mail-${key}.example.com`;
		const check = {
			status: "mismatch" as const,
			found: ["v=spf1 -all"],
			hint: null,
		};
		const row = await db.query.emailDomain.findFirst({
			where: { domain: { eq: domain } },
		});
		await db
			.update(tables.emailDomain)
			.set({
				recordChecks: {
					checkedAt: "2026-01-02T03:04:05.000Z",
					records: [
						{
							type: "TXT",
							name: `_dmarc.${domain}`,
							value: managedDmarcRecord("none", {
								rua: dmarcReportAddress(row!),
							}),
							...check,
						},
					],
				},
			})
			.where(eq(tables.emailDomain.domain, domain));

		const overview = await call(
			viewerId,
			"GET",
			`/orgs/${organizationId}/email`,
		);
		const body = (await overview.json()) as {
			domains: {
				domain: string;
				recordsCheckedAt: string | null;
				records: { name: string; check?: unknown }[];
			}[];
		};
		const custom = body.domains.find((d) => d.domain === domain);
		expect(custom?.recordsCheckedAt).toBe("2026-01-02T03:04:05.000Z");
		expect(custom?.records).toEqual([
			expect.objectContaining({ name: `_dmarc.${domain}`, check }),
		]);
	});

	test("adds receive-only domains that no request can turn into senders", async () => {
		const name = `in-${key}.example.com`;
		const path = `/orgs/${organizationId}/email/receive-only-domains`;
		expect((await call(viewerId, "POST", path, { domain: name })).status).toBe(
			403,
		);
		const added = await call(ownerId, "POST", path, { domain: name });
		expect(added.status).toBe(201);
		const { domain } = (await added.json()) as { domain: { id: string } };
		// The local provider verifies at once.
		expect(domain).toMatchObject({
			receiveOnly: true,
			status: "verified",
			receivingEnabled: false,
		});

		const patched = await call(
			ownerId,
			"PATCH",
			`/orgs/${organizationId}/email/domains/${domain.id}`,
			{
				receivingEnabled: true,
				receiveOnly: false,
				receiveOnlyStatus: null,
				status: "verified",
			},
		);
		expect(patched.status).toBe(200);
		expect(await patched.json()).toMatchObject({
			domain: { receiveOnly: true, receivingEnabled: true },
		});
		const readded = await call(
			ownerId,
			"POST",
			`/orgs/${organizationId}/email/domains`,
			{ domain: name },
		);
		expect(readded.status).toBe(409);
		expect(
			await db.query.emailDomain.findFirst({
				where: { id: domain.id },
				columns: { status: true, receiveOnlyStatus: true },
			}),
		).toEqual({ status: "pending", receiveOnlyStatus: "verified" });

		const existing = await db.query.emailDomain.findFirst({
			where: { domain: { eq: `mail-${key}.example.com` } },
		});
		expect(existing?.receiveOnlyStatus).toBeNull();
	});

	test.each([undefined, "", "false", "true"])(
		"refuses to add receive-only domains while the gate is %s",
		async (value) => {
			const name = `gated-${key}.example.com`;
			const base = `/orgs/${organizationId}/email`;
			vi.stubEnv("EMAIL_RECEIVE_ONLY_ORGANIZATIONS", value);
			try {
				const response = await call(
					ownerId,
					"POST",
					`${base}/receive-only-domains`,
					{ domain: name },
				);
				expect(response.status).toBe(403);
				expect(await response.json()).toEqual({ code: "access_not_approved" });
				await expect(storedReceiveOnly(name)).rejects.toThrow("is not stored");

				const ordinary = await call(ownerId, "POST", `${base}/domains`, {
					domain: name,
				});
				expect(ordinary.status).toBe(201);
				expect(await storedReceiveOnly(name)).toBe(false);
			} finally {
				vi.stubEnv("EMAIL_RECEIVE_ONLY_ORGANIZATIONS", organizationId);
				await db
					.delete(tables.emailDomain)
					.where(eq(tables.emailDomain.domain, name));
			}
		},
	);

	/** The mode a domain is stored in; fails when no row is stored. */
	async function storedReceiveOnly(domain: string): Promise<boolean> {
		const row = await db.query.emailDomain.findFirst({
			where: { domain, organizationId },
			columns: { receiveOnlyStatus: true },
		});
		if (!row) {
			throw new Error(`${domain} is not stored`);
		}
		return row.receiveOnlyStatus !== null;
	}

	test.each([
		["domains", "receive-only-domains", false],
		["receive-only-domains", "domains", true],
	])("a domain added through %s keeps its mode", async (won, lost, mode) => {
		const name = `${won}-${key}.example.com`;
		const base = `/orgs/${organizationId}/email`;
		const winner = await call(ownerId, "POST", `${base}/${won}`, {
			domain: name,
		});
		expect(winner.status).toBe(201);
		const loser = await call(ownerId, "POST", `${base}/${lost}`, {
			domain: name,
		});
		expect(loser.status).toBe(409);
		expect(await storedReceiveOnly(name)).toBe(mode);

		await db
			.delete(tables.emailDomain)
			.where(eq(tables.emailDomain.domain, name));
		await expect(storedReceiveOnly(name)).rejects.toThrow("is not stored");
	});

	test("one of two concurrent registrations wins, in its own mode", async () => {
		const name = `race-${key}.example.com`;
		const base = `/orgs/${organizationId}/email`;
		const [ordinary, receiveOnly] = await Promise.all(
			["domains", "receive-only-domains"].map((route) =>
				call(ownerId, "POST", `${base}/${route}`, { domain: name }),
			),
		);
		expect([ordinary.status, receiveOnly.status].sort()).toEqual([201, 409]);
		const loser = ordinary.status === 409 ? ordinary : receiveOnly;
		expect(await loser.json()).toEqual({ code: "domain_taken" });
		expect(await storedReceiveOnly(name)).toBe(receiveOnly.status === 201);
	});

	test("the ploy.email domain cannot be removed", async () => {
		const platform = await db.query.emailDomain.findFirst({
			where: { domain: { eq: `routes-${key}.ploy.email` } },
		});
		const response = await call(
			ownerId,
			"DELETE",
			`/orgs/${organizationId}/email/domains/${platform?.id}`,
		);
		expect(response.status).toBe(400);
	});

	test("only owners and admins can turn on receiving, for custom domains", async () => {
		const [platform, custom] = await Promise.all([
			db.query.emailDomain.findFirst({
				where: { domain: { eq: `routes-${key}.ploy.email` } },
			}),
			db.query.emailDomain.findFirst({
				where: { domain: { eq: `mail-${key}.example.com` } },
			}),
		]);
		const path = (id: string | undefined) =>
			`/orgs/${organizationId}/email/domains/${id}`;

		const viewer = await call(viewerId, "PATCH", path(custom?.id), {
			receivingEnabled: true,
		});
		expect(viewer.status).toBe(403);

		const owner = await call(ownerId, "PATCH", path(custom?.id), {
			receivingEnabled: true,
		});
		expect(owner.status).toBe(200);
		const { domain } = (await owner.json()) as {
			domain: {
				receivingEnabled: boolean;
				records: { purpose: string; type: string; name: string }[];
			};
		};
		expect(domain.receivingEnabled).toBe(true);
		expect(domain.records).toContainEqual(
			expect.objectContaining({
				purpose: "inbound_mx",
				type: "MX",
				name: `mail-${key}.example.com`,
			}),
		);

		const platformResponse = await call(ownerId, "PATCH", path(platform?.id), {
			receivingEnabled: false,
		});
		expect(platformResponse.status).toBe(400);
	});

	test("sets the DMARC policy of a custom domain off Ploy DNS", async () => {
		const custom = await db.query.emailDomain.findFirst({
			where: { domain: { eq: `mail-${key}.example.com` } },
		});
		const path = `/orgs/${organizationId}/email/domains/${custom?.id}`;

		const response = await call(ownerId, "PATCH", path, {
			dmarcPolicy: "quarantine",
		});
		expect(response.status).toBe(200);
		const { domain } = (await response.json()) as {
			domain: {
				dmarc: unknown;
				records: { purpose: string; value: string }[];
			};
		};
		expect(domain.dmarc).toEqual({
			setting: "quarantine",
			policy: "quarantine",
			owner: "external",
			record: null,
			recordPolicy: null,
			otherSenders: null,
		});
		expect(domain.records).toContainEqual(
			expect.objectContaining({
				purpose: "dmarc",
				value: managedDmarcRecord("quarantine", {
					rua: dmarcReportAddress(custom!),
				}),
			}),
		);

		expect(
			(await call(ownerId, "PATCH", path, { dmarcPolicy: "strict" })).status,
		).toBe(400);
		expect((await call(ownerId, "POST", `${path}/dmarc/restore`)).status).toBe(
			400,
		);
		await call(ownerId, "PATCH", path, { dmarcPolicy: "auto" });
	});

	test("members see routes and received email", async () => {
		const [project] = await db
			.insert(tables.project)
			.values({
				name: `receiver-${key}`,
				organizationId,
				deploymentUrl: `receiver-${key}.example.test`,
			})
			.returning();
		await db.insert(tables.emailRoute).values({
			organizationId,
			projectId: project.id,
			pattern: `support@routes-${key}.ploy.email`,
		});
		await db.insert(tables.emailInbound).values({
			organizationId,
			projectId: project.id,
			sesMessageId: `ses-${key}`,
			recipient: `support@routes-${key}.ploy.email`,
			envelopeFrom: "bounce@example.com",
			fromAddress: "Jane <jane@example.com>",
			subject: "Hello",
		});

		const routes = await call(
			viewerId,
			"GET",
			`/orgs/${organizationId}/email/routes`,
		);
		expect(await routes.json()).toMatchObject({
			routes: [
				{
					pattern: `support@routes-${key}.ploy.email`,
					projectName: `receiver-${key}`,
				},
			],
		});

		const inbound = await call(
			viewerId,
			"GET",
			`/orgs/${organizationId}/email/inbound`,
		);
		expect(await inbound.json()).toMatchObject({
			messages: [
				{
					recipient: `support@routes-${key}.ploy.email`,
					from: "Jane <jane@example.com>",
					projectName: `receiver-${key}`,
					status: "received",
				},
			],
		});
	});

	test("members see the bounce rate and only addresses their own email made blocked", async () => {
		const [bounced, foreign] = [
			`bounced-${key}@example.com`,
			`foreign-${key}@example.com`,
		];
		const [other] = await db
			.insert(tables.organization)
			.values({ name: `Email Other ${key}` })
			.returning();
		try {
			await db.insert(tables.emailMessage).values(
				[
					{ to: bounced, status: EmailMessageStatus.BOUNCED },
					{ to: `ok-${key}@example.com`, status: EmailMessageStatus.DELIVERED },
				].map(({ to, status }) => ({
					organizationId,
					purpose: EmailPurpose.AUTH,
					fromAddress: `noreply@routes-${key}.ploy.email`,
					toAddress: to,
					subject: "Verify your email",
					status,
				})),
			);
			await db.insert(tables.emailMessage).values({
				organizationId: other.id,
				purpose: EmailPurpose.AUTH,
				fromAddress: "noreply@other.example",
				toAddress: foreign,
				subject: "Hi",
				status: EmailMessageStatus.BOUNCED,
			});
			await db.insert(tables.emailSuppression).values(
				[bounced, foreign].map((address) => ({
					email: address,
					organizationId: null,
					reason: EmailSuppressionReason.BOUNCE,
					detail: "550 5.1.1 user unknown",
				})),
			);

			const response = await call(
				viewerId,
				"GET",
				`/orgs/${organizationId}/email/deliverability`,
			);
			expect(response.status).toBe(200);
			const body = await response.json();
			expect(body).toMatchObject({
				reputation: {
					sent: 2,
					bounced: 1,
					bounceRate: 0.5,
					maxBounceRate: 0.05,
				},
				blocked: {
					total: 1,
					addresses: [{ email: bounced, reason: "bounce" }],
				},
			});
			expect(JSON.stringify(body)).not.toContain(foreign);

			const nextPage = await call(
				viewerId,
				"GET",
				`/orgs/${organizationId}/email/deliverability?blockedOffset=1&blockedLimit=10`,
			);
			expect(await nextPage.json()).toMatchObject({
				blocked: { total: 1, addresses: [] },
			});

			const outsider = await call(
				platformAdminId,
				"GET",
				`/orgs/${organizationId}/email/deliverability`,
			);
			expect(outsider.status).toBe(404);
		} finally {
			await db
				.delete(tables.emailSuppression)
				.where(inArray(tables.emailSuppression.email, [bounced, foreign]));
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, other.id));
		}
	});
});

describe("inbound email retry", () => {
	const retryKey = crypto.randomUUID().slice(0, 8);
	const emails = ["owner", "member", "outsider"].map(
		(role) => `email-retry-${role}-${retryKey}@example.com`,
	);
	let ownerId: string;
	let memberId: string;
	let outsiderId: string;
	let organizationId: string;
	let otherOrganizationId: string;
	let projectId: string;

	beforeAll(async () => {
		const users = await db
			.insert(tables.user)
			.values(emails.map((address) => ({ email: address })))
			.returning();
		[ownerId, memberId, outsiderId] = users.map((user) => user.id);
		const [org, otherOrg] = await db
			.insert(tables.organization)
			.values([
				{ name: `Email Retry ${retryKey}` },
				{ name: `Email Retry Other ${retryKey}` },
			])
			.returning();
		organizationId = org.id;
		otherOrganizationId = otherOrg.id;
		await db.insert(tables.userOrganization).values([
			{ userId: ownerId, organizationId, role: OrganizationRole.OWNER },
			{ userId: memberId, organizationId, role: OrganizationRole.DEVELOPER },
			{
				userId: outsiderId,
				organizationId: otherOrganizationId,
				role: OrganizationRole.OWNER,
			},
		]);
		const [project] = await db
			.insert(tables.project)
			.values({
				name: `retry-${retryKey}`,
				organizationId,
				deploymentUrl: `retry-${retryKey}.example.test`,
			})
			.returning();
		projectId = project.id;
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(
				inArray(tables.organization.id, [organizationId, otherOrganizationId]),
			);
		await db.delete(tables.user).where(inArray(tables.user.email, emails));
	});

	async function seedInbound(
		overrides: Partial<typeof tables.emailInbound.$inferInsert> = {},
	) {
		const [row] = await db
			.insert(tables.emailInbound)
			.values({
				organizationId,
				projectId,
				sesMessageId: `ses-retry-${crypto.randomUUID()}`,
				recipient: `support@retry-${retryKey}.ploy.email`,
				envelopeFrom: "bounce@example.com",
				subject: "Help",
				s3Bucket: "bucket",
				s3Key: "inbound/key",
				status: EmailInboundStatus.FAILED,
				attempts: 4,
				error: "EmailError: The daily email limit has been reached.",
				...overrides,
			})
			.returning();
		return row;
	}

	function retry(userId: string, id: string, orgId = organizationId) {
		return call(userId, "POST", `/orgs/${orgId}/email/inbound/${id}/retry`);
	}

	test("an owner queues a failed email for delivery again, at most three times", async () => {
		const row = await seedInbound();

		const listed = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/inbound`,
		);
		expect(await listed.json()).toMatchObject({
			messages: [{ id: row.id, retryable: true, manualRetriesRemaining: 3 }],
		});

		const before = Date.now();
		const response = await retry(ownerId, row.id);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			message: {
				id: row.id,
				status: "received",
				attempts: 0,
				error: null,
				projectName: `retry-${retryKey}`,
				retryable: false,
				manualRetriesRemaining: 2,
			},
		});
		const queued = await db.query.emailInbound.findFirst({
			where: { id: { eq: row.id } },
		});
		expect(queued).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			attempts: 0,
			limitDeferrals: 0,
			manualRetries: 1,
		});
		expect(queued!.nextAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now());
		expect(queued!.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(
			before - 1000,
		);

		expect((await retry(ownerId, row.id)).status).toBe(409);

		await db
			.update(tables.emailInbound)
			.set({ status: EmailInboundStatus.FAILED, manualRetries: 3 })
			.where(eq(tables.emailInbound.id, row.id));
		const exhausted = await retry(ownerId, row.id);
		expect(exhausted.status).toBe(409);
		expect(await exhausted.json()).toEqual({
			message: "This email has already been retried 3 times.",
		});
	});

	test("refuses emails whose stored copy expired or that did not fail", async () => {
		const expired = await seedInbound({ s3Key: null });
		const old = await seedInbound({
			createdAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000),
		});
		const delivered = await seedInbound({
			status: EmailInboundStatus.DELIVERED,
			error: null,
		});
		for (const row of [expired, old]) {
			const response = await retry(ownerId, row.id);
			expect(response.status).toBe(409);
			expect(await response.json()).toEqual({
				message:
					"The stored copy of this email has expired, so it can no longer be delivered.",
			});
		}
		const response = await retry(ownerId, delivered.id);
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({
			message: "Only an email whose delivery failed can be retried.",
		});
	});

	test("only the organization's owners and admins can retry", async () => {
		const row = await seedInbound();
		expect((await retry(memberId, row.id)).status).toBe(403);
		expect((await retry(outsiderId, row.id)).status).toBe(404);
		expect((await retry(outsiderId, row.id, otherOrganizationId)).status).toBe(
			404,
		);
		expect(
			await db.query.emailInbound.findFirst({
				where: { id: { eq: row.id } },
				columns: { status: true, manualRetries: true },
			}),
		).toEqual({ status: EmailInboundStatus.FAILED, manualRetries: 0 });
	});
});

describe("email project filter", () => {
	const filterKey = crypto.randomUUID().slice(0, 8);
	const memberEmail = `email-filter-member-${filterKey}@example.com`;
	const outsiderEmail = `email-filter-outsider-${filterKey}@example.com`;
	let memberId: string;
	let organizationId: string;
	let otherOrganizationId: string;
	let selectedProjectId: string;
	let siblingProjectId: string;
	let foreignProjectId: string;

	beforeAll(async () => {
		const [member, outsider] = await db
			.insert(tables.user)
			.values([{ email: memberEmail }, { email: outsiderEmail }])
			.returning();
		memberId = member.id;
		const [org, otherOrg] = await db
			.insert(tables.organization)
			.values([
				{ name: `Email Filter ${filterKey}` },
				{ name: `Email Filter Other ${filterKey}` },
			])
			.returning();
		organizationId = org.id;
		otherOrganizationId = otherOrg.id;
		await db.insert(tables.userOrganization).values([
			{ userId: memberId, organizationId, role: OrganizationRole.VIEWER },
			{
				userId: outsider.id,
				organizationId: otherOrganizationId,
				role: OrganizationRole.OWNER,
			},
		]);

		const [selected, sibling, foreign] = await db
			.insert(tables.project)
			.values(
				[
					["selected", organizationId],
					["sibling", organizationId],
					["foreign", otherOrganizationId],
				].map(([name, orgId]) => ({
					name: `${name}-${filterKey}`,
					organizationId: orgId,
					deploymentUrl: `${name}-${filterKey}.example.test`,
				})),
			)
			.returning();
		selectedProjectId = selected.id;
		siblingProjectId = sibling.id;
		foreignProjectId = foreign.id;

		await db.insert(tables.emailRoute).values([
			{
				organizationId,
				projectId: selectedProjectId,
				pattern: `selected@filter-${filterKey}.ploy.email`,
			},
			{
				organizationId,
				projectId: siblingProjectId,
				pattern: `sibling@filter-${filterKey}.ploy.email`,
			},
			{
				organizationId: otherOrganizationId,
				projectId: foreignProjectId,
				pattern: `foreign@filter-${filterKey}.ploy.email`,
			},
		]);
		await db.insert(tables.projectEmailBinding).values(
			[selectedProjectId, siblingProjectId, foreignProjectId].map(
				(projectId, index) => ({
					projectId,
					inboxAddress: `inbox-${index}-${filterKey}@in.ploy.email`,
				}),
			),
		);

		const base = Date.UTC(2026, 0, 1);
		const inbound = (
			orgId: string,
			projectId: string,
			name: string,
			seconds: number,
		) => ({
			organizationId: orgId,
			projectId,
			sesMessageId: `ses-${name}-${filterKey}`,
			recipient: `${name}@filter-${filterKey}.ploy.email`,
			envelopeFrom: "bounce@example.com",
			subject: name,
			createdAt: new Date(base + seconds * 1000),
		});
		await db
			.insert(tables.emailInbound)
			.values([
				...Array.from({ length: 101 }, (_, index) =>
					inbound(
						organizationId,
						selectedProjectId,
						`selected-${index}`,
						index,
					),
				),
				...Array.from({ length: 5 }, (_, index) =>
					inbound(
						organizationId,
						siblingProjectId,
						`sibling-${index}`,
						1000 + index,
					),
				),
				inbound(otherOrganizationId, foreignProjectId, "foreign", 2000),
			]);

		const outbound = (
			orgId: string,
			projectId: string,
			name: string,
			seconds: number,
		) => ({
			organizationId: orgId,
			projectId,
			purpose: EmailPurpose.WORKER,
			fromAddress: `app@filter-${filterKey}.ploy.email`,
			toAddress: `${name}@example.com`,
			subject: `sent-${name}`,
			createdAt: new Date(base + seconds * 1000),
		});
		await db
			.insert(tables.emailMessage)
			.values([
				...Array.from({ length: 101 }, (_, index) =>
					outbound(
						organizationId,
						selectedProjectId,
						`selected-${index}`,
						index,
					),
				),
				outbound(organizationId, siblingProjectId, "sibling", 1000),
				outbound(otherOrganizationId, foreignProjectId, "foreign", 2000),
			]);
	});

	afterAll(async () => {
		for (const id of [organizationId, otherOrganizationId]) {
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, id));
		}
		for (const userEmail of [memberEmail, outsiderEmail]) {
			await db.delete(tables.user).where(eq(tables.user.email, userEmail));
		}
	});

	test("routes list only the selected project's routes and inbox", async () => {
		const response = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/routes?projectId=${selectedProjectId}`,
		);
		expect(response.status).toBe(200);
		const { routes } = (await response.json()) as {
			routes: { pattern: string; projectId: string; inbox: boolean }[];
		};
		expect(routes).toEqual([
			expect.objectContaining({
				pattern: `selected@filter-${filterKey}.ploy.email`,
				projectId: selectedProjectId,
				inbox: false,
			}),
			expect.objectContaining({
				pattern: `inbox-0-${filterKey}@in.ploy.email`,
				projectId: selectedProjectId,
				inbox: true,
			}),
		]);

		const all = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/routes`,
		);
		const allBody = (await all.json()) as { routes: { projectId: string }[] };
		expect(allBody.routes).toHaveLength(4);
		expect(new Set(allBody.routes.map((route) => route.projectId))).toEqual(
			new Set([selectedProjectId, siblingProjectId]),
		);
	});

	test("inbound returns the selected project's latest 100 after filtering", async () => {
		const response = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/inbound?projectId=${selectedProjectId}`,
		);
		expect(response.status).toBe(200);
		const { messages } = (await response.json()) as {
			messages: { subject: string; projectId: string }[];
		};
		expect(messages.map((message) => message.subject)).toEqual(
			Array.from({ length: 100 }, (_, index) => `selected-${100 - index}`),
		);
		expect(
			messages.every((message) => message.projectId === selectedProjectId),
		).toBe(true);
	});

	test("outbound returns the selected project's latest 100 sent emails", async () => {
		const response = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/outbound?projectId=${selectedProjectId}`,
		);
		expect(response.status).toBe(200);
		const { messages } = (await response.json()) as {
			messages: {
				subject: string;
				projectId: string;
				projectName: string;
				status: string;
				purpose: string;
			}[];
		};
		expect(messages.map((message) => message.subject)).toEqual(
			Array.from({ length: 100 }, (_, index) => `sent-selected-${100 - index}`),
		);
		expect(messages[0]).toMatchObject({
			projectId: selectedProjectId,
			projectName: `selected-${filterKey}`,
			status: EmailMessageStatus.SENT,
			purpose: EmailPurpose.WORKER,
		});
		expect(
			messages.every((message) => message.projectId === selectedProjectId),
		).toBe(true);

		const all = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/outbound`,
		);
		const allBody = (await all.json()) as { messages: { subject: string }[] };
		expect(allBody.messages[0].subject).toBe("sent-sibling");
		expect(
			allBody.messages.some((message) => message.subject === "sent-foreign"),
		).toBe(false);
	});

	test("stats count recent sends by status and received email", async () => {
		const sent = (projectId: string, status: EmailMessageStatus) => ({
			organizationId,
			projectId,
			purpose: EmailPurpose.WORKER,
			fromAddress: `app@filter-${filterKey}.ploy.email`,
			toAddress: `${crypto.randomUUID()}@example.com`,
			subject: "recent",
			status,
		});
		await db.insert(tables.emailMessage).values([
			sent(selectedProjectId, EmailMessageStatus.DELIVERED),
			sent(selectedProjectId, EmailMessageStatus.DELIVERED),
			sent(selectedProjectId, EmailMessageStatus.BOUNCED),
			sent(selectedProjectId, EmailMessageStatus.COMPLAINED),
			sent(selectedProjectId, EmailMessageStatus.REJECTED),
			sent(selectedProjectId, EmailMessageStatus.SENT),
			sent(siblingProjectId, EmailMessageStatus.FAILED),
			{
				...sent(selectedProjectId, EmailMessageStatus.DELIVERED),
				createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
			},
		]);
		await db.insert(tables.emailInbound).values({
			organizationId,
			projectId: selectedProjectId,
			sesMessageId: `ses-recent-${filterKey}`,
			recipient: `recent@filter-${filterKey}.ploy.email`,
			envelopeFrom: "bounce@example.com",
			subject: "recent",
		});

		const stats = async (query: string) => {
			const response = await call(
				memberId,
				"GET",
				`/orgs/${organizationId}/email/stats?${query}`,
			);
			expect(response.status).toBe(200);
			return await response.json();
		};
		expect(await stats(`projectId=${selectedProjectId}`)).toMatchObject({
			days: 7,
			sent: 6,
			delivered: 2,
			bounced: 1,
			complained: 1,
			failed: 1,
			received: 1,
		});
		expect(await stats(`projectId=${selectedProjectId}&days=30`)).toMatchObject(
			{ days: 30, sent: 7, delivered: 3 },
		);
		expect(await stats("")).toMatchObject({ sent: 7, failed: 2 });
		expect(await stats(`projectId=${foreignProjectId}`)).toMatchObject({
			sent: 0,
			received: 0,
		});
	});

	test("another organization's project discloses nothing", async () => {
		const routes = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/routes?projectId=${foreignProjectId}`,
		);
		expect(routes.status).toBe(200);
		expect(await routes.json()).toEqual({ routes: [] });

		const inbound = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/inbound?projectId=${foreignProjectId}`,
		);
		expect(inbound.status).toBe(200);
		expect(await inbound.json()).toEqual({ messages: [] });

		const outbound = await call(
			memberId,
			"GET",
			`/orgs/${organizationId}/email/outbound?projectId=${foreignProjectId}`,
		);
		expect(outbound.status).toBe(200);
		expect(await outbound.json()).toEqual({ messages: [] });

		for (const path of ["routes", "inbound", "outbound", "stats"]) {
			const response = await call(
				memberId,
				"GET",
				`/orgs/${otherOrganizationId}/email/${path}?projectId=${foreignProjectId}`,
			);
			expect(response.status).toBe(404);
		}
	});
});
