import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	tables,
} from "@meetploy/db";

import { parseInboundNotification, recordInboundEmail } from "./inbound.js";

const suffix = randomBytes(6).toString("hex");
const domain = `dsn-${suffix}.example.test`;
const bucket = `dsn-inbound-${suffix}`;
let organizationId: string;

function incoming(options: { spam?: boolean; automated?: boolean } = {}) {
	return parseInboundNotification({
		notificationType: "Received",
		mail: {
			messageId: randomBytes(12).toString("hex"),
			source: "sender@example.net",
			timestamp: new Date().toISOString(),
			headersTruncated: false,
			headers: [
				{ name: "From", value: "sender@example.net" },
				{
					name: "Auto-Submitted",
					value: options.automated ? "auto-replied" : "no",
				},
			],
			commonHeaders: {
				from: ["sender@example.net"],
				replyTo: ["not-the-envelope@example.org"],
				subject: "Mailbox question",
			},
		},
		receipt: {
			recipients: [`info@${domain}`],
			spfVerdict: { status: "PASS" },
			dmarcVerdict: { status: "PASS" },
			spamVerdict: { status: options.spam ? "FAIL" : "PASS" },
			virusVerdict: { status: "PASS" },
			action: { type: "S3", bucketName: bucket, objectKey: "inbound/message" },
		},
	})!;
}

beforeAll(async () => {
	vi.stubEnv("EMAIL_INBOUND_BUCKET", bucket);
	const [org] = await db
		.insert(tables.organization)
		.values({ name: `DSN ingress ${suffix}` })
		.returning();
	organizationId = org.id;
	await db.insert(tables.emailDomain).values({
		organizationId,
		domain,
		kind: EmailDomainKind.CUSTOM,
		status: EmailDomainStatus.VERIFIED,
		receivingEnabled: true,
	});
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

async function notices(messageId: string) {
	const inbound = await db.query.emailInbound.findFirst({
		where: { organizationId, sesMessageId: messageId },
	});
	if (!inbound) {
		throw new Error("Missing original receipt");
	}
	return {
		inbound,
		notices: await db.query.emailDeliveryNotification.findMany({
			where: { inboundId: inbound.id },
		}),
	};
}

describe("unknown mailbox failure notifications", () => {
	test("stores authenticated source metadata and enqueues one native DSN", async () => {
		const input = incoming();
		await recordInboundEmail(input);
		await recordInboundEmail(input);
		const result = await notices(input.sesMessageId);
		expect(result.inbound).toMatchObject({
			projectId: null,
			failureNotificationsAllowed: true,
			sesReceivedAt: input.sesReceivedAt,
			envelopeFrom: "sender@example.net",
		});
		expect(result.notices).toHaveLength(1);
		expect(result.notices[0]).toMatchObject({
			reason: "mailbox_missing",
			kind: "sender_failure",
			status: "pending",
		});
	});

	test("redelivery recovers a receipt whose notification enqueue was interrupted", async () => {
		const input = incoming();
		await recordInboundEmail(input);
		const first = await notices(input.sesMessageId);
		await db
			.delete(tables.emailDeliveryNotification)
			.where(eq(tables.emailDeliveryNotification.inboundId, first.inbound.id));
		await recordInboundEmail(input);
		expect((await notices(input.sesMessageId)).notices).toHaveLength(1);
	});

	test.each([{ spam: true }, { automated: true }])(
		"never enqueues a bounce for suspicious or automated mail: %j",
		async (options) => {
			const input = incoming(options);
			await recordInboundEmail(input);
			expect((await notices(input.sesMessageId)).notices).toHaveLength(0);
		},
	);
});
