import { randomBytes } from "node:crypto";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	eq,
	like,
	tables,
} from "@meetploy/db";

import { queueOwnerFailure } from "./delivery-failures.js";
import { handleSesEvent } from "./events.js";
import { setEmailProvider } from "./providers/index.js";
import { createLogProvider } from "./providers/local.js";
import { sendEmail } from "./send.js";
import { forwardInboundEmail } from "./worker-inbound.js";

import type { OutgoingRawEmail } from "./providers/types.js";

const suffix = randomBytes(6).toString("hex");
const domain = `forward-${suffix}.example.com`;
let organizationId: string;
let projectId: string;
let userId: string;
let sequence = 0;

beforeAll(async () => {
	const [org] = await db
		.insert(tables.organization)
		.values({ name: `Forward events ${suffix}` })
		.returning();
	organizationId = org.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			organizationId,
			name: `forward-${suffix}`,
			deploymentUrl: `forward-${suffix}.example.test`,
		})
		.returning();
	projectId = project.id;
	const [user] = await db
		.insert(tables.user)
		.values({ email: `owner-${suffix}@example.com`, emailVerified: true })
		.returning();
	userId = user.id;
	await db.insert(tables.userOrganization).values({ userId, organizationId });
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Forwarding",
		status: EmailAccessStatus.APPROVED,
	});
	await db.insert(tables.emailDomain).values({
		organizationId,
		domain,
		kind: EmailDomainKind.CUSTOM,
		status: EmailDomainStatus.VERIFIED,
		receivingEnabled: true,
	});
});

beforeEach(async () => {
	setEmailProvider(createLogProvider());
	await db
		.delete(tables.emailDeliveryNotification)
		.where(eq(tables.emailDeliveryNotification.organizationId, organizationId));
});

afterAll(async () => {
	setEmailProvider(null);
	await db
		.delete(tables.emailSuppression)
		.where(like(tables.emailSuppression.email, `%${suffix}%`));
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

async function original(status = EmailInboundStatus.DELIVERED) {
	const [row] = await db
		.insert(tables.emailInbound)
		.values({
			organizationId,
			projectId,
			sesMessageId: `original-${suffix}-${++sequence}`,
			recipient: `support@${domain}`,
			envelopeFrom: `sender-${suffix}@example.net`,
			fromAddress: `sender-${suffix}@example.net`,
			subject: "Private subject",
			failureNotificationsAllowed: true,
			sesReceivedAt: new Date(),
			status,
		})
		.returning();
	return { ...row, projectId };
}

async function forwarded(status = EmailInboundStatus.DELIVERED) {
	const row = await original(status);
	const to = `target-${++sequence}-${suffix}@example.net`;
	const sent = await forwardInboundEmail(row, {
		rcptTo: to,
		raw: new TextEncoder().encode("Subject: Hi\r\n\r\nPrivate body"),
		headers: {},
	});
	const message = await db.query.emailMessage.findFirst({
		where: { id: { eq: sent.id } },
	});
	return { row, message: message!, to };
}

async function notifications() {
	return await db.query.emailDeliveryNotification.findMany({
		where: { organizationId: { eq: organizationId } },
	});
}

function failure(
	messageId: string,
	to: string,
	eventType = "Bounce",
	bounceType = "Permanent",
) {
	return handleSesEvent({
		eventType,
		mail: { messageId },
		bounce: { bounceType, bouncedRecipients: [{ emailAddress: to }] },
	});
}

describe("forward delivery lifecycle", () => {
	test("authenticated eligible original gets one DSN and owner alert after a late permanent bounce", async () => {
		const { row, message, to } = await forwarded();
		await failure(message.providerMessageId!, to);
		await failure(message.providerMessageId!, to);
		await handleSesEvent({
			eventType: "Delivery",
			mail: { messageId: message.providerMessageId! },
			delivery: { recipients: [to] },
		});
		expect((await notifications()).map((n) => n.kind).sort()).toEqual([
			"owner_alert",
			"sender_failure",
		]);
		expect(
			await db.query.emailInbound.findFirst({ where: { id: { eq: row.id } } }),
		).toMatchObject({ status: EmailInboundStatus.FAILED });
		expect(
			await db.query.emailMessage.findFirst({
				where: { id: { eq: message.id } },
			}),
		).toMatchObject({ status: EmailMessageStatus.BOUNCED, inboundId: row.id });
		expect(
			await db.query.emailSuppression.findFirst({
				where: { email: { eq: to } },
			}),
		).toBeDefined();
	});

	test("a later-hour replay does not alert an original skipped by the first hourly budget", async () => {
		const blocker = await original();
		await queueOwnerFailure(blocker.id);
		const { message, to } = await forwarded();
		await failure(message.providerMessageId!, to);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(Date.now() + 60 * 60 * 1000);
			await failure(message.providerMessageId!, to);
			const owners = (await notifications()).filter(
				(n) => n.kind === "owner_alert",
			);
			expect(owners).toHaveLength(1);
			expect(owners[0].inboundId).toBe(blocker.id);
		} finally {
			vi.useRealTimers();
		}
	});

	test("concurrent delivery never overwrites a permanent bounce", async () => {
		const { message, to } = await forwarded();
		await Promise.all([
			failure(message.providerMessageId!, to),
			handleSesEvent({
				eventType: "Delivery",
				mail: { messageId: message.providerMessageId! },
				delivery: { recipients: [to] },
			}),
		]);
		expect(
			await db.query.emailMessage.findFirst({
				where: { id: { eq: message.id } },
			}),
		).toMatchObject({ status: EmailMessageStatus.BOUNCED });
	});

	test("unrelated regular sends never generate an inbound DSN", async () => {
		const to = `regular-${suffix}@example.net`;
		const sent = await sendEmail({
			organizationId,
			projectId,
			purpose: EmailPurpose.WORKER,
			from: `support@${domain}`,
			to,
			subject: "Hello",
			html: "",
			text: "Hi",
		});
		await failure(sent.providerMessageId, to);
		expect(await notifications()).toEqual([]);
	});

	test("transient bounces do not terminally fail a forwarded original", async () => {
		const { row, message, to } = await forwarded();
		await failure(message.providerMessageId!, to, "Bounce", "Transient");
		expect(await notifications()).toEqual([]);
		expect(
			await db.query.emailInbound.findFirst({ where: { id: { eq: row.id } } }),
		).toMatchObject({ status: EmailInboundStatus.DELIVERED });
	});

	test.each(["Reject", "RenderingFailure"])(
		"%s permanently fails the original",
		async (eventType) => {
			const { row, message, to } = await forwarded();
			await failure(message.providerMessageId!, to, eventType);
			expect((await notifications()).map((n) => n.kind).sort()).toEqual([
				"owner_alert",
				"sender_failure",
			]);
			expect(
				await db.query.emailInbound.findFirst({
					where: { id: { eq: row.id } },
				}),
			).toMatchObject({ status: EmailInboundStatus.FAILED });
		},
	);

	test.each([EmailInboundStatus.REJECTED, EmailInboundStatus.DROPPED])(
		"%s originals remain silent after forward failure",
		async (status) => {
			const { row, message, to } = await forwarded(status);
			await failure(message.providerMessageId!, to);
			expect(await notifications()).toEqual([]);
			expect(
				await db.query.emailInbound.findFirst({
					where: { id: { eq: row.id } },
				}),
			).toMatchObject({ status });
		},
	);

	test("unauthenticated originals alert the owner without sending a DSN", async () => {
		const { row, message, to } = await forwarded();
		await db
			.update(tables.emailInbound)
			.set({ failureNotificationsAllowed: false })
			.where(eq(tables.emailInbound.id, row.id));
		await failure(message.providerMessageId!, to);
		expect((await notifications()).map((n) => n.kind)).toEqual(["owner_alert"]);
	});

	test("worker input cannot spoof the original association", async () => {
		const row = await original();
		const other = await original();
		const input = {
			inboundId: other.id,
			rcptTo: `pinned-${suffix}@example.net`,
			raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
			headers: {},
		};
		const sent = await forwardInboundEmail(row, input);
		expect(
			await db.query.emailMessage.findFirst({ where: { id: { eq: sent.id } } }),
		).toMatchObject({ inboundId: row.id });
	});

	test("retains the linked failed attempt when the provider throws", async () => {
		const row = await original(EmailInboundStatus.RECEIVED);
		const provider = createLogProvider();
		provider.sendRaw = vi
			.fn()
			.mockRejectedValueOnce(new Error("provider unavailable"));
		setEmailProvider(provider);
		await expect(
			forwardInboundEmail(row, {
				rcptTo: `failed-${suffix}@example.net`,
				raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
				headers: {},
			}),
		).rejects.toMatchObject({ code: "send_failed" });
		expect(
			await db.query.emailMessage.findFirst({
				where: { inboundId: { eq: row.id } },
			}),
		).toMatchObject({ inboundId: row.id, status: EmailMessageStatus.FAILED });
		expect(await notifications()).toEqual([]);
	});

	test("correlates immediate SNS before provider returns without resetting terminal status", async () => {
		const row = await original(EmailInboundStatus.RECEIVED);
		const provider = createLogProvider();
		provider.sendRaw = vi.fn(async (input: OutgoingRawEmail) => {
			const stored = await db.query.emailMessage.findFirst({
				where: { inboundId: { eq: row.id } },
			});
			expect(stored).toBeDefined();
			await handleSesEvent({
				eventType: "Bounce",
				mail: {
					messageId: `wrong-${suffix}`,
					tags: {
						ploy_message: [input.tags.ploy_message],
						organization: ["unrelated-organization"],
					},
				},
				bounce: {
					bounceType: "Permanent",
					bouncedRecipients: [{ emailAddress: input.to[0] }],
				},
			});
			expect(await notifications()).toEqual([]);
			expect(
				await db.query.emailInbound.findFirst({
					where: { id: { eq: row.id } },
				}),
			).toMatchObject({ status: EmailInboundStatus.RECEIVED });
			await handleSesEvent({
				eventType: "Bounce",
				mail: {
					messageId: `early-${suffix}`,
					tags: Object.fromEntries(
						Object.entries(input.tags).map(([key, value]) => [key, [value]]),
					),
				},
				bounce: {
					bounceType: "Permanent",
					bouncedRecipients: [{ emailAddress: input.to[0] }],
				},
			});
			return {
				messageId: `early-${suffix}`,
				headerMessageId: `<early-${suffix}>`,
			};
		});
		setEmailProvider(provider);
		const sent = await forwardInboundEmail(row, {
			rcptTo: `early-${suffix}@example.net`,
			raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
			headers: {},
		});
		expect(
			await db.query.emailMessage.findFirst({ where: { id: { eq: sent.id } } }),
		).toMatchObject({ status: EmailMessageStatus.BOUNCED, inboundId: row.id });
		expect(
			await db.query.emailInbound.findFirst({ where: { id: { eq: row.id } } }),
		).toMatchObject({ status: EmailInboundStatus.FAILED });
		expect((await notifications()).map((n) => n.kind).sort()).toEqual([
			"owner_alert",
			"sender_failure",
		]);
	});
});
