import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import {
	db,
	eq,
	tables,
	EmailDomainKind,
	EmailDomainStatus,
	EmailInboundStatus,
	EmailSuppressionReason,
	OrganizationRole,
} from "@meetploy/db";

import {
	queueOwnerFailure,
	queueSenderFailure,
	processEmailDeliveryNotifications as dispatchNotifications,
} from "./delivery-failures.js";

const mocks = vi.hoisted(() => ({
	slot: vi.fn(),
	budget: vi.fn(),
	bounce: vi.fn(),
	send: vi.fn(),
	daily: vi.fn(),
	recipient: vi.fn(),
}));
vi.mock("@meetploy/cache", () => ({
	redisClient: { set: mocks.slot, eval: mocks.budget },
}));
vi.mock("./providers/index.js", () => ({
	emailProvider: () => ({
		name: "ses",
		sendBounce: mocks.bounce,
		send: mocks.send,
	}),
}));
vi.mock("./quotas.js", () => ({
	consumeDailyQuota: mocks.daily,
	consumeRecipientQuota: mocks.recipient,
}));

const suffix = randomBytes(5).toString("hex");
let organizationId: string;
let projectId: string;
let ownerId: string;
const domain = `failure-${suffix}.example.com`;
let counter = 0;
async function inbound(
	extra: Partial<typeof tables.emailInbound.$inferInsert> = {},
) {
	const [row] = await db
		.insert(tables.emailInbound)
		.values({
			organizationId,
			projectId,
			sesMessageId: `ses-${suffix}-${counter++}`,
			recipient: `receive@${domain}`,
			envelopeFrom: `sender-${counter}@example.com`,
			sesReceivedAt: new Date(),
			failureNotificationsAllowed: true,
			status: EmailInboundStatus.FAILED,
			...extra,
		})
		.returning();
	return row;
}
async function notification(inboundId: string) {
	return await db.query.emailDeliveryNotification.findFirst({
		where: { inboundId },
	});
}
beforeAll(async () => {
	const [org] = await db
		.insert(tables.organization)
		.values({ name: `Failures ${suffix}` })
		.returning();
	organizationId = org.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			organizationId,
			name: "Failure project",
			deploymentUrl: `failure-${suffix}`,
		})
		.returning();
	projectId = project.id;
	await db.insert(tables.emailDomain).values({
		organizationId,
		domain,
		kind: EmailDomainKind.CUSTOM,
		status: EmailDomainStatus.VERIFIED,
		receivingEnabled: true,
	});
	const [owner] = await db
		.insert(tables.user)
		.values({ email: `owner-${suffix}@example.com`, emailVerified: true })
		.returning();
	ownerId = owner.id;
	await db
		.insert(tables.userOrganization)
		.values({ organizationId, userId: ownerId, role: OrganizationRole.OWNER });
});
beforeEach(async () => {
	await db
		.update(tables.emailDomain)
		.set({ receivingEnabled: true, status: EmailDomainStatus.VERIFIED })
		.where(eq(tables.emailDomain.organizationId, organizationId));
	await db
		.delete(tables.emailDeliveryNotification)
		.where(eq(tables.emailDeliveryNotification.organizationId, organizationId));
	vi.clearAllMocks();
	mocks.slot.mockResolvedValue("OK");
	mocks.budget.mockResolvedValue(1);
	mocks.bounce.mockResolvedValue({ messageId: `bounce-${counter}` });
	mocks.send.mockResolvedValue({
		messageId: `alert-${counter}`,
		headerMessageId: "<alert>",
	});
	mocks.daily.mockResolvedValue(true);
	mocks.recipient.mockResolvedValue(true);
});
afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, ownerId));
});
test("durably deduplicates missing-mailbox failures without a project and dispatches a native bounce", async () => {
	const row = await inbound({
		projectId: null,
		status: EmailInboundStatus.DROPPED,
	});
	await Promise.all([
		queueSenderFailure(row.id, "mailbox_missing"),
		queueSenderFailure(row.id, "delivery_failed"),
	]);
	expect(await notification(row.id)).toMatchObject({
		status: "pending",
		kind: "sender_failure",
	});
	await Promise.all([
		processEmailDeliveryNotifications(),
		processEmailDeliveryNotifications(),
	]);
	expect(mocks.bounce).toHaveBeenCalledTimes(1);
	expect(mocks.budget).toHaveBeenCalledWith(
		expect.any(String),
		3,
		expect.stringContaining(`email:dsn:org:${organizationId}:`),
		expect.stringContaining("email:dsn:source:"),
		"email:delivery-failure:global-slot",
		expect.any(String),
	);
	expect(mocks.bounce.mock.calls[0][0]).toMatchObject({
		originalMessageId: row.sesMessageId,
		recipient: row.recipient,
	});
	expect(mocks.bounce.mock.calls[0][0]).not.toHaveProperty("to");
	expect(await notification(row.id)).toMatchObject({
		status: "sent",
		attempts: 1,
	});
});
test("never queues unauthenticated, null-envelope, expired or rejected mail", async () => {
	for (const extra of [
		{ failureNotificationsAllowed: false },
		{ envelopeFrom: "<>" },
		{ sesReceivedAt: new Date(Date.now() - 86400001) },
		{ status: EmailInboundStatus.REJECTED },
		{ status: EmailInboundStatus.DROPPED },
	]) {
		const row = await inbound(extra);
		await queueSenderFailure(row.id, "delivery_failed");
		expect(await notification(row.id)).toBeUndefined();
	}
});
test("rechecks eligibility and suppressions at dispatch", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	await db
		.update(tables.emailInbound)
		.set({ failureNotificationsAllowed: false })
		.where(eq(tables.emailInbound.id, row.id));
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({ status: "suppressed" });
});
test("fails closed when the global Redis slot is unavailable", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	mocks.budget.mockRejectedValue(new Error("Redis offline"));
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({
		status: "pending",
		attempts: 0,
	});
	// Leave no runnable row for subsequent cases.
	await db
		.update(tables.emailDeliveryNotification)
		.set({ status: "suppressed" })
		.where(eq(tables.emailDeliveryNotification.inboundId, row.id));
});
test("does not retry ambiguous provider failure or an abandoned sending row", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	mocks.bounce.mockRejectedValue(new Error("socket timeout private content"));
	await processEmailDeliveryNotifications();
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).toHaveBeenCalledTimes(1);
	expect(await notification(row.id)).toMatchObject({
		status: "failed",
		lastError: "provider_outcome_uncertain",
	});
	const abandoned = await inbound();
	await queueSenderFailure(abandoned.id, "delivery_failed");
	await db
		.update(tables.emailDeliveryNotification)
		.set({ status: "sending" })
		.where(eq(tables.emailDeliveryNotification.inboundId, abandoned.id));
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).toHaveBeenCalledTimes(1);
});
test("retries only definitive AWS throttles and caps attempts", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	mocks.bounce.mockRejectedValue(
		Object.assign(new Error("Throttling"), {
			name: "ThrottlingException",
			$metadata: { httpStatusCode: 429 },
		}),
	);
	await processEmailDeliveryNotifications();
	expect(await notification(row.id)).toMatchObject({
		status: "pending",
		attempts: 1,
	});
	await db
		.update(tables.emailDeliveryNotification)
		.set({ attempts: 4, nextAttemptAt: new Date(0) })
		.where(eq(tables.emailDeliveryNotification.inboundId, row.id));
	await processEmailDeliveryNotifications();
	expect(await notification(row.id)).toMatchObject({
		status: "failed",
		attempts: 5,
	});
});
test("alerts verified admins once per UTC hour independently of sender authentication without private content", async () => {
	const [unverified] = await db
		.insert(tables.user)
		.values({ email: `unverified-${suffix}@example.com`, emailVerified: false })
		.returning();
	const [developer] = await db
		.insert(tables.user)
		.values({ email: `developer-${suffix}@example.com`, emailVerified: true })
		.returning();
	await db.insert(tables.userOrganization).values([
		{ organizationId, userId: unverified.id, role: OrganizationRole.ADMIN },
		{ organizationId, userId: developer.id, role: OrganizationRole.DEVELOPER },
	]);
	const row = await inbound({
		failureNotificationsAllowed: false,
		subject: "secret subject",
		error: "secret stack",
		envelopeFrom: "secret@example.com",
	});
	await queueOwnerFailure(row.id);
	await queueOwnerFailure((await inbound()).id);
	await processEmailDeliveryNotifications();
	expect(mocks.send).toHaveBeenCalledTimes(1);
	const email = mocks.send.mock.calls[0][0];
	expect(email.to).toEqual([`owner-${suffix}@example.com`]);
	expect(email.disableRetries).toBe(true);
	expect(JSON.stringify(email)).not.toContain("secret");
	expect(await notification(row.id)).toMatchObject({ status: "sent" });
	await db.delete(tables.user).where(eq(tables.user.id, unverified.id));
	await db.delete(tables.user).where(eq(tables.user.id, developer.id));
});

test("suppresses an address added to suppression after enqueue", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	const [suppression] = await db
		.insert(tables.emailSuppression)
		.values({
			organizationId,
			email: row.envelopeFrom,
			reason: EmailSuppressionReason.BOUNCE,
		})
		.returning();
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({ status: "suppressed" });
	await db
		.delete(tables.emailSuppression)
		.where(eq(tables.emailSuppression.id, suppression.id));
});

test("rechecks SES expiry and verified receiving policy before dispatch", async () => {
	const expired = await inbound();
	await queueSenderFailure(expired.id, "delivery_failed");
	await db
		.update(tables.emailInbound)
		.set({ sesReceivedAt: new Date(Date.now() - 86400001) })
		.where(eq(tables.emailInbound.id, expired.id));
	await processEmailDeliveryNotifications();
	expect(await notification(expired.id)).toMatchObject({
		status: "suppressed",
	});
	const disabled = await inbound();
	await queueSenderFailure(disabled.id, "delivery_failed");
	await db
		.update(tables.emailDomain)
		.set({ receivingEnabled: false })
		.where(eq(tables.emailDomain.domain, domain));
	await processEmailDeliveryNotifications();
	expect(await notification(disabled.id)).toMatchObject({
		status: "suppressed",
	});
	expect(mocks.bounce).not.toHaveBeenCalled();
	await db
		.update(tables.emailDomain)
		.set({ receivingEnabled: true })
		.where(eq(tables.emailDomain.domain, domain));
});

test("defers rather than sending when fail-closed sender/org budgets deny", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	mocks.budget.mockResolvedValue(0);
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({
		status: "pending",
		attempts: 0,
	});
	await db
		.update(tables.emailDeliveryNotification)
		.set({ status: "suppressed" })
		.where(eq(tables.emailDeliveryNotification.inboundId, row.id));
});

test("owner alerts have a separate administrative budget and a working dashboard link", async () => {
	const row = await inbound();
	mocks.daily.mockImplementation(
		async (...args: unknown[]) => args[1] !== "worker",
	);
	await queueOwnerFailure(row.id);
	await processEmailDeliveryNotifications();
	expect(mocks.send).toHaveBeenCalledWith(
		expect.objectContaining({
			text: expect.stringContaining(
				`https://meetploy.com/dashboard/${organizationId}/email`,
			),
		}),
	);
	expect(mocks.daily).toHaveBeenCalledWith(
		projectId,
		"delivery-notifications",
		500,
		1,
	);
});

test("an exhausted sender budget does not consume the slot or starve owner alerts", async () => {
	const sender = await inbound();
	const owner = await inbound();
	await queueSenderFailure(sender.id, "delivery_failed");
	await queueOwnerFailure(owner.id);
	await db
		.update(tables.emailDeliveryNotification)
		.set({ nextAttemptAt: new Date(0) })
		.where(eq(tables.emailDeliveryNotification.inboundId, sender.id));
	mocks.budget.mockResolvedValue(-1);
	let slotUsed = false;
	mocks.slot.mockImplementation(async () => {
		if (slotUsed) {
			return null;
		}
		slotUsed = true;
		return "OK";
	});
	await processEmailDeliveryNotifications();
	expect(await notification(sender.id)).toMatchObject({
		status: "suppressed",
		lastError: "sender_notification_rate_limited",
	});
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(mocks.send).toHaveBeenCalledTimes(1);
});

test("a queued owner alert is suppressed after its project is deleted", async () => {
	const row = await inbound();
	await queueOwnerFailure(row.id);
	await db
		.update(tables.emailInbound)
		.set({ projectId: null })
		.where(eq(tables.emailInbound.id, row.id));
	await db
		.update(tables.emailDeliveryNotification)
		.set({ projectId: null })
		.where(eq(tables.emailDeliveryNotification.inboundId, row.id));
	await processEmailDeliveryNotifications();
	expect(mocks.send).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({ status: "suppressed" });
});

test("a pending sender report is suppressed if the original delivery is recovered", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	await db
		.update(tables.emailInbound)
		.set({ status: EmailInboundStatus.DELIVERED })
		.where(eq(tables.emailInbound.id, row.id));
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({ status: "suppressed" });
});

test("accepts small clock skew in the trusted SES receive time", async () => {
	const row = await inbound({ sesReceivedAt: new Date(Date.now() + 30_000) });
	await queueSenderFailure(row.id, "delivery_failed");
	expect(await notification(row.id)).toMatchObject({ status: "pending" });
});
async function processEmailDeliveryNotifications() {
	// PostgreSQL defaults have microsecond precision; make test notifications explicitly due.
	await db
		.update(tables.emailDeliveryNotification)
		.set({ nextAttemptAt: new Date(0) })
		.where(eq(tables.emailDeliveryNotification.organizationId, organizationId));
	await dispatchNotifications();
}
test("waits for the scheduled attempt before dispatching a notification", async () => {
	const row = await inbound();
	await queueSenderFailure(row.id, "delivery_failed");
	await db
		.update(tables.emailDeliveryNotification)
		.set({ nextAttemptAt: new Date(Date.now() + 60_000) })
		.where(eq(tables.emailDeliveryNotification.inboundId, row.id));
	await dispatchNotifications();
	expect(mocks.bounce).not.toHaveBeenCalled();
	expect(await notification(row.id)).toMatchObject({
		status: "pending",
		attempts: 0,
	});
	await processEmailDeliveryNotifications();
	expect(mocks.bounce).toHaveBeenCalledTimes(1);
	expect(await notification(row.id)).toMatchObject({
		status: "sent",
		attempts: 1,
	});
});
