import { randomBytes, randomUUID } from "node:crypto";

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
	EmailInboundStatus,
	eq,
	tables,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	RequestLogs,
} from "@meetploy/db";
import { exactColumns } from "@meetploy/db/testing/exact-columns";
import * as emailService from "@meetploy/email";
import { requestLogMode } from "@meetploy/logger";
import { fullHour, groupErrorEvents } from "@meetploy/shared";

import {
	EMAIL_LIMIT_MAX_DEFERRALS,
	EMAIL_RETRY_DELAYS_MS,
	limitResumesAt,
	processEmailInboundJob,
} from "./email-inbound.js";

import type * as EmailPackage from "@meetploy/email";
import type * as MeetployTools from "@meetploy/tools";

const recipient = `support@queue-${randomBytes(6).toString("hex")}.example.com`;

const {
	getInboundEmail,
	handlerInternalFetch,
	TooLarge,
	queueOwnerFailure,
	queueSenderFailure,
} = vi.hoisted(() => {
	class TooLarge extends Error {}
	return {
		getInboundEmail: vi.fn(),
		handlerInternalFetch: vi.fn(),
		TooLarge,
		queueOwnerFailure: vi.fn().mockResolvedValue(undefined),
		queueSenderFailure: vi.fn().mockResolvedValue(undefined),
	};
});

vi.mock("@meetploy/email", async () => ({
	...(await vi.importActual<typeof EmailPackage>("@meetploy/email")),
	getInboundEmail,
	InboundEmailTooLargeError: TooLarge,
	queueOwnerFailure,
	queueSenderFailure,
}));

vi.mock("@meetploy/tools", async (importOriginal) => ({
	...(await importOriginal<typeof MeetployTools>()),
	handlerInternalFetch,
}));

const suffix = randomBytes(4).toString("hex");
let organizationId: string;
let projectId: string;

async function seed(
	overrides: Partial<typeof tables.emailInbound.$inferInsert> = {},
) {
	const [row] = await db
		.insert(tables.emailInbound)
		.values({
			organizationId,
			projectId,
			sesMessageId: `ses-${randomBytes(6).toString("hex")}`,
			recipient,
			envelopeFrom: "bounce@example.com",
			subject: "Hi",
			s3Bucket: "bucket",
			s3Key: "inbound/key",
			nextAttemptAt: new Date(Date.now() - 1000),
			...overrides,
		})
		.returning();
	return row;
}

async function reload(id: string) {
	return await db.query.emailInbound.findFirst({ where: { id: { eq: id } } });
}

beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Inbound job ${suffix}` })
		.returning();
	organizationId = organization.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			name: `inbound-job-${suffix}`,
			organizationId,
			deploymentUrl: `inbound-job-${suffix}.example.test`,
		})
		.returning();
	projectId = project.id;
	await db.insert(tables.emailDomain).values({
		organizationId,
		domain: recipient.split("@")[1],
		kind: EmailDomainKind.CUSTOM,
		status: EmailDomainStatus.VERIFIED,
		receivingEnabled: true,
	});
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

beforeEach(async () => {
	vi.clearAllMocks();
	await db
		.update(tables.emailDomain)
		.set({
			status: EmailDomainStatus.VERIFIED,
			receivingEnabled: true,
		})
		.where(eq(tables.emailDomain.organizationId, organizationId));
	await db
		.delete(tables.emailAccess)
		.where(eq(tables.emailAccess.organizationId, organizationId));
	await db
		.delete(tables.emailRoute)
		.where(eq(tables.emailRoute.projectId, projectId));
	await db
		.insert(tables.emailRoute)
		.values({ organizationId, projectId, pattern: recipient });
	await db
		.delete(tables.emailInbound)
		.where(eq(tables.emailInbound.organizationId, organizationId));
	getInboundEmail.mockResolvedValue(
		new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
	);
});

describe("email-inbound job", () => {
	test.each(["disabled", "unverified", "suspended", "unrouted"])(
		"revokes a queued delivery when the receiver becomes %s",
		async (state) => {
			const row = await seed();
			if (state === "disabled") {
				await db
					.update(tables.emailDomain)
					.set({ receivingEnabled: false })
					.where(eq(tables.emailDomain.organizationId, organizationId));
			} else if (state === "unverified") {
				await db
					.update(tables.emailDomain)
					.set({ status: EmailDomainStatus.FAILED })
					.where(eq(tables.emailDomain.organizationId, organizationId));
			} else if (state === "suspended") {
				await db.insert(tables.emailAccess).values({
					organizationId,
					useCase: "Support receiving",
					status: EmailAccessStatus.SUSPENDED,
				});
			} else {
				await db
					.delete(tables.emailRoute)
					.where(eq(tables.emailRoute.projectId, projectId));
			}
			await processEmailInboundJob();
			expect(queueSenderFailure).not.toHaveBeenCalled();
			expect(queueOwnerFailure).not.toHaveBeenCalled();
			expect(getInboundEmail).not.toHaveBeenCalled();
			expect(handlerInternalFetch).not.toHaveBeenCalled();
			expect(await reload(row.id)).toMatchObject({
				status: EmailInboundStatus.DROPPED,
			});
		},
	);

	test("delivers the raw message to the production deployment", async () => {
		const row = await seed();
		handlerInternalFetch.mockResolvedValue(Response.json({ success: true }));

		await processEmailInboundJob();

		const [host, path, init] = handlerInternalFetch.mock.calls[0] as [
			string,
			string,
			RequestInit & { headers: Record<string, string> },
		];
		expect(host).toBe(`inbound-job-${suffix}.example.test`);
		expect(path).toBe("/_ploy/email/trigger");
		expect(init.headers).toMatchObject({
			"X-Ploy-Email-Trigger": "true",
			"X-Ploy-Email-Id": row.id,
			"X-Ploy-Email-From": "bounce@example.com",
			"X-Ploy-Email-To": recipient,
		});
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.DELIVERED,
			attempts: 1,
			nextAttemptAt: null,
		});
	});

	test("does not overwrite an asynchronous permanent forward failure on completion", async () => {
		const row = await seed();
		handlerInternalFetch.mockImplementationOnce(async () => {
			await db
				.update(tables.emailInbound)
				.set({
					status: EmailInboundStatus.FAILED,
					error: "The forwarded message could not be delivered.",
					nextAttemptAt: null,
				})
				.where(eq(tables.emailInbound.id, row.id));
			return Response.json({ success: true });
		});
		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.FAILED,
			error: "The forwarded message could not be delivered.",
		});
	});

	test("records a rejection from setReject()", async () => {
		const row = await seed();
		handlerInternalFetch.mockResolvedValue(
			Response.json({ success: true, rejected: "Unknown sender" }),
		);

		await processEmailInboundJob();

		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.REJECTED,
			rejectReason: "Unknown sender",
			failureNotificationsAllowed: false,
		});
		expect(queueSenderFailure).not.toHaveBeenCalled();
		expect(queueOwnerFailure).not.toHaveBeenCalled();
	});

	test("retries a failing handler with backoff, then fails", async () => {
		const row = await seed();
		handlerInternalFetch.mockImplementation(async () =>
			Response.json({ success: false, error: "boom" }, { status: 500 }),
		);

		for (let attempt = 1; attempt <= EMAIL_RETRY_DELAYS_MS.length; attempt++) {
			const before = Date.now();
			await processEmailInboundJob();
			const current = await reload(row.id);
			expect(current).toMatchObject({
				status: EmailInboundStatus.RECEIVED,
				attempts: attempt,
				error: "boom",
			});
			expect(current!.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(
				before + EMAIL_RETRY_DELAYS_MS[attempt - 1] - 1000,
			);
			expect(queueOwnerFailure).toHaveBeenCalledTimes(1);
			expect(queueOwnerFailure).toHaveBeenCalledWith(row.id, expect.anything());
			expect(queueSenderFailure).not.toHaveBeenCalled();
			await db
				.update(tables.emailInbound)
				.set({ nextAttemptAt: new Date(Date.now() - 1000) })
				.where(eq(tables.emailInbound.id, row.id));
		}

		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.FAILED,
			attempts: EMAIL_RETRY_DELAYS_MS.length + 1,
		});
		expect(queueOwnerFailure).toHaveBeenCalledTimes(1);
		expect(queueSenderFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			"delivery_failed",
			expect.anything(),
		);
	});

	test("fails without retry when the deployment has no email() handler", async () => {
		const row = await seed();
		handlerInternalFetch.mockResolvedValue(
			Response.json(
				{ success: false, code: "no_email_handler", error: "No handler" },
				{ status: 501 },
			),
		);

		await processEmailInboundJob();

		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.FAILED,
			error: "No handler",
		});
		expect(queueOwnerFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			expect.anything(),
		);
		expect(queueSenderFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			"delivery_failed",
			expect.anything(),
		);
	});

	test("waits for the daily limit to reset without using an attempt or notifying anyone", async () => {
		const row = await seed();
		handlerInternalFetch.mockImplementation(async () =>
			Response.json(
				{
					success: false,
					code: "quota_exceeded",
					error: "EmailError: The daily email limit has been reached.",
				},
				{ status: 500 },
			),
		);

		for (let deferral = 1; deferral <= EMAIL_LIMIT_MAX_DEFERRALS; deferral++) {
			await processEmailInboundJob();
			const current = await reload(row.id);
			expect(current).toMatchObject({
				status: EmailInboundStatus.RECEIVED,
				attempts: 0,
				limitDeferrals: deferral,
				error: "EmailError: The daily email limit has been reached.",
			});
			const now = new Date();
			const midnight = Date.UTC(
				now.getUTCFullYear(),
				now.getUTCMonth(),
				now.getUTCDate() + 1,
			);
			expect(current!.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(
				midnight + 60_000,
			);
			expect(current!.nextAttemptAt!.getTime()).toBeLessThanOrEqual(
				midnight + 11 * 60_000,
			);
			expect(queueOwnerFailure).not.toHaveBeenCalled();
			expect(queueSenderFailure).not.toHaveBeenCalled();
			await db
				.update(tables.emailInbound)
				.set({ nextAttemptAt: new Date(Date.now() - 1000) })
				.where(eq(tables.emailInbound.id, row.id));
		}

		await processEmailInboundJob();
		const current = await reload(row.id);
		expect(current).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			attempts: 1,
			limitDeferrals: EMAIL_LIMIT_MAX_DEFERRALS,
		});
		expect(current!.nextAttemptAt!.getTime()).toBeLessThan(
			Date.now() + EMAIL_RETRY_DELAYS_MS[0] + 1000,
		);
		expect(queueOwnerFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			expect.anything(),
		);
		expect(queueSenderFailure).not.toHaveBeenCalled();

		handlerInternalFetch.mockResolvedValue(Response.json({ success: true }));
		await db
			.update(tables.emailInbound)
			.set({ nextAttemptAt: new Date(Date.now() - 1000) })
			.where(eq(tables.emailInbound.id, row.id));
		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.DELIVERED,
			error: null,
		});
	});

	test("waits an hour when the per-recipient limit refuses a forward", async () => {
		const row = await seed();
		handlerInternalFetch.mockResolvedValue(
			Response.json(
				{
					success: false,
					code: "recipient_rate_limited",
					error: "EmailError: Too many emails to this address.",
				},
				{ status: 500 },
			),
		);
		const before = Date.now();

		await processEmailInboundJob();

		const current = await reload(row.id);
		expect(current).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			attempts: 0,
			limitDeferrals: 1,
		});
		expect(current!.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(
			before + 61 * 60_000,
		);
		expect(queueOwnerFailure).not.toHaveBeenCalled();
		expect(queueSenderFailure).not.toHaveBeenCalled();
	});

	test("retries a limit refusal normally when the stored copy expires before the reset", async () => {
		const row = await seed({
			createdAt: new Date(Date.now() - 14 * 24 * 60 * 60 * 1000 + 60_000),
		});
		handlerInternalFetch.mockResolvedValue(
			Response.json(
				{ success: false, code: "quota_exceeded", error: "limit" },
				{ status: 500 },
			),
		);

		await processEmailInboundJob();

		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			attempts: 1,
			limitDeferrals: 0,
			error: "limit",
		});
		expect(queueOwnerFailure).toHaveBeenCalledTimes(1);
	});

	test("resumes a daily-limit wait just after the next UTC midnight", () => {
		const now = new Date("2026-11-24T23:59:00.000Z");
		for (let run = 0; run < 20; run++) {
			const resumeAt = limitResumesAt("quota_exceeded", now)!.getTime();
			expect(resumeAt).toBeGreaterThanOrEqual(
				Date.parse("2026-11-25T00:01:00.000Z"),
			);
			expect(resumeAt).toBeLessThanOrEqual(
				Date.parse("2026-11-25T00:11:00.000Z"),
			);
		}
		expect(limitResumesAt("send_failed", now)).toBeNull();
		expect(limitResumesAt(undefined, now)).toBeNull();
	});

	test("drops messages that are too large", async () => {
		const row = await seed();
		getInboundEmail.mockRejectedValue(new TooLarge("too large"));

		await processEmailInboundJob();

		expect(handlerInternalFetch).not.toHaveBeenCalled();
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.DROPPED,
			error: "too large",
		});
		expect(queueOwnerFailure).not.toHaveBeenCalled();
		expect(queueSenderFailure).not.toHaveBeenCalled();
	});

	test("alerts once on a first storage failure but keeps the retry schedule", async () => {
		const row = await seed();
		getInboundEmail.mockRejectedValueOnce(new Error("storage unavailable"));
		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			attempts: 1,
		});
		expect(queueOwnerFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			expect.anything(),
		);
		expect(queueSenderFailure).not.toHaveBeenCalled();
	});

	test("expired storage is terminal and notifies sender and owner", async () => {
		const row = await seed({ s3Key: null });
		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.FAILED,
		});
		expect(queueOwnerFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			expect.anything(),
		);
		expect(queueSenderFailure).toHaveBeenCalledExactlyOnceWith(
			row.id,
			"delivery_failed",
			expect.anything(),
		);
	});

	describe("relayed replies", () => {
		const domain = recipient.split("@")[1];
		const relayAddress = `support+ploy-${randomBytes(10).toString("hex")}@${domain}`;

		beforeEach(async () => {
			await db
				.delete(tables.emailReplyRelay)
				.where(eq(tables.emailReplyRelay.projectId, projectId));
			await db.insert(tables.emailReplyRelay).values({
				organizationId,
				projectId,
				address: relayAddress,
				sender: recipient,
				replier: "me@example.org",
				recipient: '"Jane" <jane@example.com>',
				inReplyTo: "<order-1@example.com>",
				references: "<order-1@example.com>",
			});
			getInboundEmail.mockResolvedValue(
				new TextEncoder().encode(
					"From: me@example.org\r\nSubject: Re: Hi\r\n\r\nShips today",
				),
			);
		});

		test("sends the reply on instead of delivering it", async () => {
			await db.insert(tables.emailAccess).values({
				organizationId,
				useCase: "Support receiving",
				status: EmailAccessStatus.APPROVED,
			});
			const row = await seed({ recipient: relayAddress });

			await processEmailInboundJob();

			expect(handlerInternalFetch).not.toHaveBeenCalled();
			expect(await reload(row.id)).toMatchObject({
				status: EmailInboundStatus.RELAYED,
				error: null,
			});
			const sent = await db.query.emailMessage.findFirst({
				where: { organizationId: { eq: organizationId } },
				orderBy: { createdAt: "desc" },
			});
			expect(sent).toMatchObject({
				fromAddress: recipient,
				toAddress: "jane@example.com",
				subject: "Re: Hi",
			});
		});

		test("fails without retry when sending is refused", async () => {
			const row = await seed({ recipient: relayAddress });

			await processEmailInboundJob();

			expect(await reload(row.id)).toMatchObject({
				status: EmailInboundStatus.FAILED,
				nextAttemptAt: null,
				error: "Email sending is not enabled for this organization.",
			});
		});

		test("revokes a queued relay when the original route is removed", async () => {
			const row = await seed({ recipient: relayAddress });
			await db
				.delete(tables.emailRoute)
				.where(eq(tables.emailRoute.projectId, projectId));
			await processEmailInboundJob();
			expect(getInboundEmail).not.toHaveBeenCalled();
			expect(handlerInternalFetch).not.toHaveBeenCalled();
			expect(await reload(row.id)).toMatchObject({
				status: EmailInboundStatus.DROPPED,
			});
		});

		test("relays replies through a relay whose former expiry has passed", async () => {
			await db.insert(tables.emailAccess).values({
				organizationId,
				useCase: "Support receiving",
				status: EmailAccessStatus.APPROVED,
			});
			await db
				.update(tables.emailReplyRelay)
				.set({ expiresAt: new Date(Date.now() - 1000) })
				.where(eq(tables.emailReplyRelay.address, relayAddress));
			const row = await seed({ recipient: relayAddress });

			await processEmailInboundJob();

			expect(handlerInternalFetch).not.toHaveBeenCalled();
			expect(await reload(row.id)).toMatchObject({
				status: EmailInboundStatus.RELAYED,
				error: null,
			});
		});
	});

	test("leaves messages that are not due alone", async () => {
		const row = await seed({ nextAttemptAt: new Date(Date.now() + 60_000) });

		await processEmailInboundJob();

		expect(handlerInternalFetch).not.toHaveBeenCalled();
		expect((await reload(row.id))?.attempts).toBe(0);
	});
});

test("a terminal delivery failure and its notification outbox commit together", async () => {
	const row = await seed({ s3Key: null });
	queueSenderFailure.mockRejectedValueOnce(
		new Error("notification outbox unavailable"),
	);
	await processEmailInboundJob();
	expect(await reload(row.id)).toMatchObject({
		status: EmailInboundStatus.RECEIVED,
		error: null,
	});
});

test("an interrupted first-failure alert can be recovered on the next delivery attempt", async () => {
	const row = await seed();
	getInboundEmail.mockRejectedValue(new Error("storage unavailable"));
	queueOwnerFailure.mockRejectedValueOnce(
		new Error("notification outbox unavailable"),
	);
	await processEmailInboundJob();
	expect(await reload(row.id)).toMatchObject({
		status: EmailInboundStatus.RECEIVED,
		error: null,
	});
	await db
		.update(tables.emailInbound)
		.set({ nextAttemptAt: new Date(0) })
		.where(eq(tables.emailInbound.id, row.id));
	await processEmailInboundJob();
	expect(queueOwnerFailure).toHaveBeenCalledTimes(2);
});

test("records a typed project error once when delivery first fails", async () => {
	const deploymentId = `email-error-${suffix}`;
	await db
		.update(tables.project)
		.set({ latestDeploymentId: deploymentId })
		.where(eq(tables.project.id, projectId));
	try {
		const row = await seed();
		getInboundEmail.mockRejectedValue(new Error("storage unavailable"));
		await processEmailInboundJob();
		const logs = await db.query.liveLog.findMany({
			where: { deploymentId, traceId: row.id },
		});
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			level: "error",
			requestUrl: "/_ploy/email/trigger",
			message: {
				message: "EmailDeliveryError: The message could not be read. Retrying.",
			},
			metadata: { source: "email", inboundId: row.id, projectId },
		});
		await db
			.update(tables.emailInbound)
			.set({ nextAttemptAt: new Date(0) })
			.where(eq(tables.emailInbound.id, row.id));
		await processEmailInboundJob();
		expect(
			await db.query.liveLog.findMany({
				where: { deploymentId, traceId: row.id },
			}),
		).toHaveLength(1);
	} finally {
		await db
			.delete(tables.liveLog)
			.where(eq(tables.liveLog.deploymentId, deploymentId));
		await db
			.update(tables.project)
			.set({ latestDeploymentId: null })
			.where(eq(tables.project.id, projectId));
	}
});

test("names neither the message nor the time with request logs off", async () => {
	const deploymentId = `email-error-off-${suffix}`;
	await db
		.update(tables.project)
		.set({ latestDeploymentId: deploymentId, requestLogs: RequestLogs.OFF })
		.where(eq(tables.project.id, projectId));
	try {
		const row = await seed();
		getInboundEmail.mockRejectedValue(new Error("storage unavailable"));
		await processEmailInboundJob();
		const logs = await db.query.liveLog.findMany({ where: { deploymentId } });
		expect(logs).toHaveLength(1);
		expect(JSON.stringify(logs)).not.toContain(row.id);
		expect(logs[0]).toMatchObject({
			requestUrl: "",
			traceId: null,
			timestamp: fullHour(logs[0].timestamp),
			createdAt: fullHour(logs[0].createdAt),
			processedAt: null,
			metadata: { source: "email", projectId },
			sequence: 1,
		});
	} finally {
		await db
			.delete(tables.liveLog)
			.where(eq(tables.liveLog.deploymentId, deploymentId));
		await db
			.delete(tables.liveLogSequence)
			.where(eq(tables.liveLogSequence.deploymentId, deploymentId));
		await db
			.update(tables.project)
			.set({ latestDeploymentId: null, requestLogs: RequestLogs.FULL })
			.where(eq(tables.project.id, projectId));
	}
});

test.each(["send_failed", "access_not_approved"] as const)(
	"exposes relay %s failures in project error logs",
	async (code) => {
		const deploymentId = `relay-error-${suffix}`;
		const address = `support+ploy-${randomBytes(10).toString("hex")}@${recipient.split("@")[1]}`;
		await db
			.update(tables.project)
			.set({ latestDeploymentId: deploymentId })
			.where(eq(tables.project.id, projectId));
		await db.insert(tables.emailReplyRelay).values({
			organizationId,
			projectId,
			address,
			sender: recipient,
			replier: "reply@example.org",
			recipient: "sender@example.org",
		});
		const relay = vi
			.spyOn(emailService, "relayReply")
			.mockRejectedValue(
				new emailService.EmailError(code, "The email could not be sent."),
			);
		try {
			const row = await seed({ recipient: address });
			await processEmailInboundJob();
			const logs = await db.query.liveLog.findMany({
				where: { deploymentId, traceId: row.id },
			});
			expect(logs).toHaveLength(1);
			expect(logs[0].level).toBe("error");
			const grouped = groupErrorEvents(
				logs.map((log) => ({ ...log, timestamp: log.timestamp.toISOString() })),
			);
			expect(grouped.issues[0]).toMatchObject({
				type: "EmailDeliveryError",
				count: 1,
			});
			expect((await reload(row.id))?.status).toBe(
				code === "send_failed"
					? EmailInboundStatus.RECEIVED
					: EmailInboundStatus.FAILED,
			);
		} finally {
			relay.mockRestore();
			await db
				.delete(tables.liveLog)
				.where(eq(tables.liveLog.deploymentId, deploymentId));
			await db
				.update(tables.project)
				.set({ latestDeploymentId: null })
				.where(eq(tables.project.id, projectId));
		}
	},
);

describe("a received email with request logs off", () => {
	const received = () => ({
		id: randomUUID(),
		createdAt: fullHour(Date.now()),
		updatedAt: fullHour(Date.now()),
		sesReceivedAt: fullHour(Date.now()),
	});
	const setLogs = async (requestLogs: RequestLogs) =>
		await db
			.update(tables.project)
			.set({ requestLogs })
			.where(eq(tables.project.id, projectId));
	const exactOf = async (id: string) => exactColumns((await reload(id)) ?? {});

	beforeEach(async () => await setLogs(RequestLogs.OFF));
	afterAll(async () => await setLogs(RequestLogs.FULL));

	const answers: [EmailInboundStatus, object][] = [
		[EmailInboundStatus.DELIVERED, { success: true }],
		[EmailInboundStatus.REJECTED, { success: true, rejected: "Spam" }],
		[EmailInboundStatus.FAILED, { code: "no_email_handler" }],
	];
	test.each(answers)(
		"has no exact time when it is %s",
		async (status, answer) => {
			const row = await seed(received());
			const modes: string[] = [];
			handlerInternalFetch.mockImplementation(async () => {
				// Lines and spans of the delivery depend on this.
				modes.push(requestLogMode());
				expect(await exactOf(row.id)).toEqual(["nextAttemptAt"]);
				return Response.json(answer);
			});
			await processEmailInboundJob();
			const done = await reload(row.id);
			expect(done?.status).toBe(status);
			expect(done?.deliveredAt !== null).toBe(
				status !== EmailInboundStatus.FAILED,
			);
			expect(await exactOf(row.id)).toEqual([]);
			expect(modes).toEqual(["off"]);
		},
	);

	test("has none left when all attempts failed, also of a stopped worker", async () => {
		const row = await seed(received());
		handlerInternalFetch.mockRejectedValue(new Error("down"));
		const due = async () =>
			await db
				.update(tables.emailInbound)
				.set({ nextAttemptAt: new Date(Date.now() - 1000) })
				.where(eq(tables.emailInbound.id, row.id));
		for (const _ of EMAIL_RETRY_DELAYS_MS) {
			await processEmailInboundJob();
			expect(await exactOf(row.id)).toEqual(["nextAttemptAt"]);
			await due();
		}
		// A worker that stopped leaves the lease, which the next one waits for.
		await processEmailInboundJob();
		expect((await reload(row.id))?.status).toBe(EmailInboundStatus.FAILED);
		expect(await exactOf(row.id)).toEqual([]);
	});

	test("has none left when its project was deleted", async () => {
		const [gone] = await db
			.insert(tables.project)
			.values({
				name: `gone-${suffix}`,
				organizationId,
				deploymentUrl: `gone-${suffix}.example.test`,
				requestLogs: RequestLogs.OFF,
			})
			.returning();
		const row = await seed({ ...received(), projectId: gone.id });
		await db.delete(tables.project).where(eq(tables.project.id, gone.id));
		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			projectId: null,
			status: EmailInboundStatus.DROPPED,
		});
		expect(await exactOf(row.id)).toEqual([]);
	});

	test("is rounded if it came in before the setting was turned off", async () => {
		const row = await seed({ sesReceivedAt: new Date() });
		handlerInternalFetch.mockResolvedValue(Response.json({ success: true }));
		await processEmailInboundJob();
		// Its id is replaced when the stored data of the project is deleted.
		expect(await exactOf(row.id)).toEqual(["id"]);
	});

	test("is stored as before with request logs full", async () => {
		await setLogs(RequestLogs.FULL);
		const row = await seed({ sesReceivedAt: new Date() });
		const modes: string[] = [];
		handlerInternalFetch.mockImplementation(async () => {
			modes.push(requestLogMode());
			return Response.json({ success: true });
		});
		await processEmailInboundJob();
		expect(await reload(row.id)).toMatchObject({
			createdAt: row.createdAt,
			sesReceivedAt: row.sesReceivedAt,
		});
		expect(await exactOf(row.id)).toEqual([
			"createdAt",
			"deliveredAt",
			"id",
			"sesReceivedAt",
			"updatedAt",
		]);
		expect(modes).toEqual(["full"]);
	});
});
