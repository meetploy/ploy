import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
	db,
	EmailAccessStatus,
	EmailDomainStatus,
	EmailMessageStatus,
	EmailPurpose,
	eq,
	like,
	tables,
} from "@meetploy/db";

import { provisionPlatformDomain } from "./domains.js";
import { handleSesEvent } from "./events.js";
import { sendEmail } from "./send.js";

import type { EmailError } from "./errors.js";

const suffix = randomBytes(4).toString("hex");
const label = `acme-${suffix}`;
let organizationId: string;

function send(to: string, from = `Acme <noreply@${label}.ploy.email>`) {
	return sendEmail({
		organizationId,
		projectId: null,
		purpose: EmailPurpose.AUTH,
		from,
		to,
		subject: "Verify your email",
		html: "<p>Hi</p>",
		text: "Hi",
	});
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		return (error as EmailError).code;
	}
	throw new Error("expected the send to fail");
}

async function bounce(messageId: string, recipient: string) {
	await handleSesEvent({
		eventType: "Bounce",
		mail: { messageId },
		bounce: {
			bounceType: "Permanent",
			bouncedRecipients: [
				{ emailAddress: recipient, diagnosticCode: "550 5.1.1 user unknown" },
			],
		},
	});
}

beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Email test ${suffix}` })
		.returning();
	organizationId = organization.id;
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Verification emails for our storefront.",
	});
});

afterAll(async () => {
	await db
		.delete(tables.emailSuppression)
		.where(like(tables.emailSuppression.email, `%${suffix}%`));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("sendEmail", () => {
	test("refuses organizations that are not approved", async () => {
		expect(await errorCode(send("user@example.com"))).toBe(
			"access_not_approved",
		);
	});

	test("sends from the organization's verified ploy.email domain", async () => {
		const domain = await provisionPlatformDomain(organizationId, label);
		expect(domain.status).toBe(EmailDomainStatus.VERIFIED);
		await db
			.update(tables.emailAccess)
			.set({ status: EmailAccessStatus.APPROVED })
			.where(eq(tables.emailAccess.organizationId, organizationId));

		const sent = await send("User@Example.com");
		const message = await db.query.emailMessage.findFirst({
			where: { id: { eq: sent.id } },
		});
		expect(message).toMatchObject({
			fromAddress: `noreply@${label}.ploy.email`,
			toAddress: "user@example.com",
			status: EmailMessageStatus.SENT,
		});
	});

	test("refuses senders on domains the organization has not verified", async () => {
		expect(
			await errorCode(send("user@example.com", "noreply@other.ploy.email")),
		).toBe("domain_not_verified");
	});

	test("suppresses hard-bounced recipients", async () => {
		const recipient = `gone-${suffix}@example.com`;
		const sent = await send(recipient);
		await bounce(sent.providerMessageId, recipient);

		const message = await db.query.emailMessage.findFirst({
			where: { id: { eq: sent.id } },
		});
		expect(message?.status).toBe(EmailMessageStatus.BOUNCED);
		expect(await errorCode(send(recipient))).toBe("recipient_suppressed");
	});

	test("pauses the organization when its bounce rate gets too high", async () => {
		const sent = [];
		for (let index = 0; index < 60; index++) {
			sent.push(await send(`bulk-${index}-${suffix}@example.com`));
		}
		await bounce(sent[0].providerMessageId, `bulk-0-${suffix}@example.com`);
		await bounce(sent[1].providerMessageId, `bulk-1-${suffix}@example.com`);

		const access = await db.query.emailAccess.findFirst({
			where: { organizationId: { eq: organizationId } },
		});
		expect(access?.status).toBe(EmailAccessStatus.SUSPENDED);
		expect(access?.reviewNote).toContain("bounce rate");
		expect(await errorCode(send("user@example.com"))).toBe(
			"access_not_approved",
		);
	});
});
