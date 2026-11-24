import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailAccessStatus,
	EmailDomainStatus,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	like,
	tables,
} from "@meetploy/db";

import { provisionPlatformDomain } from "./domains.js";
import { handleSesEvent } from "./events.js";
import { getEmailReputation, listBlockedAddresses } from "./reputation.js";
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
		expect(sent.messageId).toBe(`<${sent.providerMessageId}@localhost>`);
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

	test("sends one email to several recipients with a row each", async () => {
		const to = [
			`multi-a-${suffix}@example.com`,
			`multi-b-${suffix}@example.com`,
		];
		const sent = await sendEmail({
			organizationId,
			projectId: null,
			purpose: EmailPurpose.WORKER,
			from: `noreply@${label}.ploy.email`,
			to,
			cc: [`multi-c-${suffix}@example.com`, to[0]],
			bcc: [`multi-d-${suffix}@example.com`],
			subject: "Team update",
			html: "",
			text: "Hello team",
		});

		expect(sent.ids).toHaveLength(4);
		expect(sent.id).toBe(sent.ids[0]);
		const rows = await db.query.emailMessage.findMany({
			where: { providerMessageId: { eq: sent.providerMessageId } },
			orderBy: { toAddress: "asc" },
		});
		expect(rows.map((row) => row.toAddress)).toEqual([
			`multi-a-${suffix}@example.com`,
			`multi-b-${suffix}@example.com`,
			`multi-c-${suffix}@example.com`,
			`multi-d-${suffix}@example.com`,
		]);

		await bounce(sent.providerMessageId, `multi-b-${suffix}@example.com`);
		const statuses = await db.query.emailMessage.findMany({
			where: { providerMessageId: { eq: sent.providerMessageId } },
			columns: { toAddress: true, status: true },
			orderBy: { toAddress: "asc" },
		});
		expect(statuses.map((row) => row.status)).toEqual([
			EmailMessageStatus.SENT,
			EmailMessageStatus.BOUNCED,
			EmailMessageStatus.SENT,
			EmailMessageStatus.SENT,
		]);
	});

	test("sends to nobody when one recipient is refused", async () => {
		const fresh = `fresh-${suffix}@example.com`;
		expect(
			await errorCode(
				sendEmail({
					organizationId,
					projectId: null,
					purpose: EmailPurpose.WORKER,
					from: `noreply@${label}.ploy.email`,
					to: [fresh, `multi-b-${suffix}@example.com`],
					subject: "Hi",
					html: "",
					text: "Hi",
				}),
			),
		).toBe("recipient_suppressed");
		expect(
			await db.query.emailMessage.findFirst({
				where: { toAddress: { eq: fresh } },
			}),
		).toBeUndefined();
	});

	test("refuses more than 50 recipients", async () => {
		expect(
			await errorCode(
				sendEmail({
					organizationId,
					projectId: null,
					purpose: EmailPurpose.WORKER,
					from: `noreply@${label}.ploy.email`,
					to: Array.from(
						{ length: 51 },
						(_, index) => `many-${index}-${suffix}@example.com`,
					),
					subject: "Hi",
					html: "",
					text: "Hi",
				}),
			),
		).toBe("too_many_recipients");
	});

	test("counts every recipient against the daily limit", async () => {
		const access = await db.query.emailAccess.findFirst({
			where: { organizationId: { eq: organizationId } },
		});
		// Four worker recipients were sent above; two more exceed a limit of five.
		await db
			.update(tables.emailAccess)
			.set({ projectDailyLimit: 5 })
			.where(eq(tables.emailAccess.organizationId, organizationId));
		expect(
			await errorCode(
				sendEmail({
					organizationId,
					projectId: null,
					purpose: EmailPurpose.WORKER,
					from: `noreply@${label}.ploy.email`,
					to: [
						`quota-a-${suffix}@example.com`,
						`quota-b-${suffix}@example.com`,
					],
					subject: "Hi",
					html: "",
					text: "Hi",
				}),
			),
		).toBe("quota_exceeded");
		await db
			.update(tables.emailAccess)
			.set({ projectDailyLimit: access!.projectDailyLimit })
			.where(eq(tables.emailAccess.organizationId, organizationId));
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

		const reputation = await getEmailReputation(organizationId);
		expect(reputation.bounced).toBeGreaterThanOrEqual(2);
		expect(reputation.bounceRate).toBeGreaterThan(reputation.maxBounceRate);
		const blocked = await listBlockedAddresses(organizationId);
		expect(blocked.total).toBe(blocked.addresses.length);
		expect(blocked.addresses).toEqual(
			expect.arrayContaining(
				[0, 1].map((index) =>
					expect.objectContaining({
						email: `bulk-${index}-${suffix}@example.com`,
						reason: EmailSuppressionReason.BOUNCE,
					}),
				),
			),
		);
		expect(await errorCode(send(`bulk-0-${suffix}@example.com`))).toBe(
			"access_not_approved",
		);
	});

	test("does not pause again for bounces reviewed before a resume", async () => {
		const [admin] = await db
			.insert(tables.user)
			.values({
				name: "Admin",
				email: `admin-${suffix}@example.com`,
				emailVerified: true,
			})
			.returning();
		try {
			await db
				.update(tables.emailAccess)
				.set({
					status: EmailAccessStatus.APPROVED,
					reviewNote: null,
					reviewedAt: new Date(),
					reviewedByUserId: admin.id,
				})
				.where(eq(tables.emailAccess.organizationId, organizationId));
			expect(await getEmailReputation(organizationId)).toMatchObject({
				sent: 0,
				bounced: 0,
			});

			// A permanently bounced address stays blocked after the resume.
			expect(await errorCode(send(`bulk-1-${suffix}@example.com`))).toBe(
				"recipient_suppressed",
			);

			const late = await send(`late-${suffix}@example.com`);
			await bounce(late.providerMessageId, `late-${suffix}@example.com`);
			const access = await db.query.emailAccess.findFirst({
				where: { organizationId: { eq: organizationId } },
			});
			// One bounce among fewer than 50 sends is too few to judge.
			expect(access?.status).toBe(EmailAccessStatus.APPROVED);
		} finally {
			await db
				.update(tables.emailAccess)
				.set({ reviewedByUserId: null })
				.where(eq(tables.emailAccess.organizationId, organizationId));
			await db.delete(tables.user).where(eq(tables.user.id, admin.id));
		}
	});
});

describe("successful send bookkeeping", () => {
	test("does not retry an accepted email when provider-ID bookkeeping fails", async () => {
		await db
			.update(tables.emailAccess)
			.set({ status: EmailAccessStatus.APPROVED })
			.where(eq(tables.emailAccess.organizationId, organizationId));
		const update = vi.spyOn(db, "update").mockImplementationOnce(() => {
			throw new Error("Email log unavailable");
		});
		try {
			const sent = await send(`log-failure-${suffix}@example.com`);
			expect(sent.id).toBeTruthy();
			expect(sent.ids).toEqual([sent.id]);
			expect(sent.messageId).toBeTruthy();
			expect(update).toHaveBeenCalledOnce();
		} finally {
			update.mockRestore();
		}
	});
});
