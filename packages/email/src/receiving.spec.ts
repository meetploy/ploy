import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	EmailInboundStatus,
	eq,
	tables,
} from "@meetploy/db";

import { recordInboundEmail } from "./inbound.js";

const suffix = randomBytes(6).toString("hex");
const bucket = `receiving-${suffix}`;
let organizationId: string;
let projectId: string;
const domains = [`first-${suffix}.example.com`, `second-${suffix}.example.org`];

function notification(recipients: string[]) {
	const sesMessageId = randomBytes(12).toString("hex");
	return {
		sesMessageId,
		source: "customer@example.net",
		recipients,
		from: "customer@example.net",
		replyTo: null,
		messageId: "<customer@example.net>",
		subject: "Support conversation",
		bucket,
		objectKey: `inbound/${sesMessageId}`,
		spam: false,
		virus: false,
		spf: "PASS",
		dkim: "PASS",
		dmarc: "PASS",
	};
}

async function receive(recipient: string) {
	const incoming = notification([recipient]);
	await recordInboundEmail(incoming);
	return await db.query.emailInbound.findFirst({
		where: { sesMessageId: incoming.sesMessageId },
	});
}

beforeAll(async () => {
	vi.stubEnv("EMAIL_INBOUND_BUCKET", bucket);
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Receiving ${suffix}` })
		.returning();
	organizationId = organization.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			organizationId,
			name: `receiving-${suffix}`,
			deploymentUrl: `receiving-${suffix}.example.test`,
		})
		.returning();
	projectId = project.id;
	await db.insert(tables.emailDomain).values(
		domains.map((domain) => ({
			organizationId,
			domain,
			kind: EmailDomainKind.CUSTOM,
			status: EmailDomainStatus.VERIFIED,
			receivingEnabled: true,
		})),
	);
	await db.insert(tables.emailRoute).values(
		domains.map((domain) => ({
			organizationId,
			projectId,
			pattern: `support@${domain}`,
		})),
	);
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("verified custom-domain receiving", () => {
	test.each(domains)(
		"routes %s without a domain-specific infrastructure rule",
		async (domain) => {
			expect(await receive(`support+conversation-42@${domain}`)).toMatchObject({
				organizationId,
				projectId,
				status: EmailInboundStatus.RECEIVED,
				recipient: `support+conversation-42@${domain}`,
			});
		},
	);

	test.each([EmailDomainStatus.PENDING, EmailDomainStatus.FAILED])(
		"refuses a %s domain despite receiving intent",
		async (status) => {
			await db
				.update(tables.emailDomain)
				.set({ status })
				.where(eq(tables.emailDomain.domain, domains[0]));
			try {
				expect(await receive(`support@${domains[0]}`)).toBeUndefined();
			} finally {
				await db
					.update(tables.emailDomain)
					.set({ status: EmailDomainStatus.VERIFIED })
					.where(eq(tables.emailDomain.domain, domains[0]));
			}
		},
	);

	test("refuses a disabled receiver", async () => {
		await db
			.update(tables.emailDomain)
			.set({ receivingEnabled: false })
			.where(eq(tables.emailDomain.domain, domains[0]));
		try {
			expect(await receive(`support@${domains[0]}`)).toBeUndefined();
		} finally {
			await db
				.update(tables.emailDomain)
				.set({ receivingEnabled: true })
				.where(eq(tables.emailDomain.domain, domains[0]));
		}
	});

	test("drops mail to suspended organizations", async () => {
		await db.insert(tables.emailAccess).values({
			organizationId,
			useCase: "Receive support requests",
			status: EmailAccessStatus.SUSPENDED,
		});
		try {
			expect(await receive(`support@${domains[0]}`)).toMatchObject({
				status: EmailInboundStatus.DROPPED,
				error: expect.stringContaining("suspended"),
			});
		} finally {
			await db
				.delete(tables.emailAccess)
				.where(eq(tables.emailAccess.organizationId, organizationId));
		}
	});

	test("does not fall back to a parent's route for unknown subdomains", async () => {
		expect(await receive(`support@unregistered.${domains[0]}`)).toBeUndefined();
	});
});

test("never routes an organization's recipient to another organization's project", async () => {
	const [foreignOrganization] = await db
		.insert(tables.organization)
		.values({ name: `Foreign ${suffix}` })
		.returning();
	const [foreignProject] = await db
		.insert(tables.project)
		.values({
			organizationId: foreignOrganization.id,
			name: `foreign-${suffix}`,
			deploymentUrl: `foreign-${suffix}.example.test`,
		})
		.returning();
	await db
		.update(tables.emailRoute)
		.set({ projectId: foreignProject.id })
		.where(eq(tables.emailRoute.pattern, `support@${domains[0]}`));
	try {
		expect(await receive(`support@${domains[0]}`)).toMatchObject({
			projectId: null,
			status: EmailInboundStatus.DROPPED,
		});
	} finally {
		await db
			.update(tables.emailRoute)
			.set({ projectId })
			.where(eq(tables.emailRoute.pattern, `support@${domains[0]}`));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, foreignOrganization.id));
	}
});

test("authorizes mixed recipients independently and records duplicate notifications once", async () => {
	await db
		.update(tables.emailDomain)
		.set({ status: EmailDomainStatus.PENDING })
		.where(eq(tables.emailDomain.domain, domains[1]));
	try {
		const incoming = notification([
			`support@${domains[0]}`,
			`support@${domains[1]}`,
			"unknown@not-registered.example.net",
		]);
		await recordInboundEmail(incoming);
		await recordInboundEmail(incoming);
		const rows = await db.query.emailInbound.findMany({
			where: { sesMessageId: incoming.sesMessageId },
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			recipient: `support@${domains[0]}`,
			organizationId,
			projectId,
		});
	} finally {
		await db
			.update(tables.emailDomain)
			.set({ status: EmailDomainStatus.VERIFIED })
			.where(eq(tables.emailDomain.domain, domains[1]));
	}
});
