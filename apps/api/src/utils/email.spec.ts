import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { deliverPlatformEmail } from "@/utils/email.js";

import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	EmailPurpose,
	eq,
	tables,
} from "@meetploy/db";

const suffix = randomBytes(4).toString("hex");
const domain = `platform-${suffix}.test`;
const recipient = `user-${suffix}@example.com`;
let organizationId: string;

const message = {
	to: recipient,
	subject: "Verify your email address",
	html: "<p>Hi</p>",
	text: "Hi",
};

beforeAll(async () => {
	vi.stubEnv("PLATFORM_EMAIL_FROM", `Ploy <contact@${domain}>`);
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Platform email ${suffix}` })
		.returning();
	organizationId = organization.id;
	await db.insert(tables.emailAccess).values({
		organizationId,
		status: EmailAccessStatus.APPROVED,
		useCase: "Ploy account emails.",
	});
	await db.insert(tables.emailDomain).values({
		organizationId,
		domain,
		kind: EmailDomainKind.CUSTOM,
	});
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("deliverPlatformEmail", () => {
	test("does not send until the sender's domain is verified", async () => {
		expect(await deliverPlatformEmail(message)).toBe("unconfigured");
	});

	test("sends through Ploy Email as the domain's organization", async () => {
		await db
			.update(tables.emailDomain)
			.set({ status: EmailDomainStatus.VERIFIED })
			.where(eq(tables.emailDomain.domain, domain));

		expect(await deliverPlatformEmail(message)).toBe("sent");

		const sent = await db.query.emailMessage.findFirst({
			where: { organizationId: { eq: organizationId } },
		});
		expect(sent).toMatchObject({
			projectId: null,
			purpose: EmailPurpose.AUTH,
			fromAddress: `contact@${domain}`,
			toAddress: recipient,
		});
	});

	test("reports refused sends as failed", async () => {
		await db
			.update(tables.emailAccess)
			.set({ status: EmailAccessStatus.SUSPENDED })
			.where(eq(tables.emailAccess.organizationId, organizationId));

		expect(await deliverPlatformEmail(message)).toBe("failed");
	});
});
