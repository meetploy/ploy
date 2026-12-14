import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailAccessStatus,
	EmailInboundStatus,
	EmailSuppressionReason,
	eq,
	tables,
} from "@meetploy/db";

import { provisionPlatformDomain } from "./domains.js";
import { parseInboundNotification, recordInboundEmail } from "./inbound.js";
import { messageHeader } from "./mime.js";
import { emailProvider } from "./providers/index.js";
import { isReplyRelayAddress, relayReply } from "./reply-relay.js";
import { forwardInboundEmail, replyToInboundEmail } from "./worker-inbound.js";

import type { EmailError } from "./errors.js";

const BUCKET = "ploy-email-inbound-test";
const suffix = randomBytes(4).toString("hex");
const label = `inbox-${suffix}`;
const domain = `${label}.ploy.email`;
let organizationId: string;
let projectId: string;

function notification(overrides: Record<string, unknown> = {}) {
	const messageId = `ses-${randomBytes(6).toString("hex")}`;
	return {
		notificationType: "Received",
		mail: {
			source: "bounce@example.com",
			messageId,
			destination: [`support@${domain}`],
			commonHeaders: {
				from: ['"Jane" <jane@example.com>'],
				to: [`support@${domain}`],
				subject: "Where is my order?",
				messageId: "<order-1@example.com>",
			},
		},
		receipt: {
			recipients: [`support@${domain}`, `nobody@${domain}`],
			spamVerdict: { status: "PASS" },
			virusVerdict: { status: "PASS" },
			action: {
				type: "S3",
				bucketName: BUCKET,
				objectKey: `inbound/${messageId}`,
			},
		},
		...overrides,
	};
}

async function rows(sesMessageId: string) {
	return await db.query.emailInbound.findMany({
		where: { sesMessageId: { eq: sesMessageId } },
		orderBy: { recipient: "asc" },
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

beforeAll(async () => {
	vi.stubEnv("EMAIL_INBOUND_BUCKET", BUCKET);
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Inbound test ${suffix}` })
		.returning();
	organizationId = organization.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			name: `inbound-${suffix}`,
			organizationId,
			deploymentUrl: `inbound-${suffix}.example.test`,
		})
		.returning();
	projectId = project.id;
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Support inbox for our storefront customers.",
		status: EmailAccessStatus.APPROVED,
	});
	await provisionPlatformDomain(organizationId, label);
	await db.insert(tables.emailRoute).values({
		organizationId,
		projectId,
		pattern: `support@${domain}`,
	});
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("parseInboundNotification", () => {
	test("reads a received notification stored in S3", () => {
		const parsed = parseInboundNotification(notification());
		expect(parsed).toMatchObject({
			source: "bounce@example.com",
			from: '"Jane" <jane@example.com>',
			messageId: "<order-1@example.com>",
			bucket: BUCKET,
			spam: false,
			virus: false,
		});
	});

	test("ignores other notifications", () => {
		expect(parseInboundNotification({ notificationType: "Bounce" })).toBeNull();
		expect(
			parseInboundNotification(
				notification({
					receipt: { recipients: ["a@b.com"], action: { type: "Lambda" } },
				}),
			),
		).toBeNull();
	});
});

describe("recordInboundEmail", () => {
	test("routes known addresses and drops the rest, once", async () => {
		const parsed = parseInboundNotification(notification())!;
		await recordInboundEmail(parsed);
		await recordInboundEmail(parsed);

		expect(
			(await rows(parsed.sesMessageId)).map((row) => ({
				recipient: row.recipient,
				projectId: row.projectId,
				status: row.status,
			})),
		).toEqual([
			{
				recipient: `nobody@${domain}`,
				projectId: null,
				status: EmailInboundStatus.DROPPED,
			},
			{
				recipient: `support@${domain}`,
				projectId,
				status: EmailInboundStatus.RECEIVED,
			},
		]);
	});

	test("routes a +tagged address like the address without it", async () => {
		const base = notification();
		const parsed = parseInboundNotification({
			...base,
			receipt: { ...base.receipt, recipients: [`Support+Order-7@${domain}`] },
		})!;
		await recordInboundEmail(parsed);
		expect(await rows(parsed.sesMessageId)).toMatchObject([
			{
				recipient: `support+order-7@${domain}`,
				projectId,
				status: EmailInboundStatus.RECEIVED,
			},
		]);
	});

	test("drops spam and viruses", async () => {
		const parsed = parseInboundNotification(
			notification({
				receipt: {
					...notification().receipt,
					recipients: [`support@${domain}`],
					spamVerdict: { status: "FAIL" },
				},
			}),
		)!;
		await recordInboundEmail(parsed);
		const [row] = await rows(parsed.sesMessageId);
		expect(row.status).toBe(EmailInboundStatus.DROPPED);
		expect(row.error).toContain("spam");
	});

	test("ignores messages stored outside the inbound bucket", async () => {
		const base = notification();
		const parsed = parseInboundNotification({
			...base,
			receipt: {
				...base.receipt,
				action: { ...base.receipt.action, bucketName: "someone-else" },
			},
		})!;
		await recordInboundEmail(parsed);
		expect(await rows(parsed.sesMessageId)).toEqual([]);
	});
});

describe("inbox addresses", () => {
	const inbox = `${randomBytes(10).toString("hex")}@in.ploy.email`;
	let inboxOrganizationId: string;
	let inboxProjectId: string;

	function inboxNotification(recipient = inbox) {
		const base = notification();
		return parseInboundNotification({
			...base,
			receipt: { ...base.receipt, recipients: [recipient] },
		})!;
	}

	beforeAll(async () => {
		const [organization] = await db
			.insert(tables.organization)
			.values({ name: `Inbox test ${suffix}` })
			.returning();
		inboxOrganizationId = organization.id;
		const [project] = await db
			.insert(tables.project)
			.values({
				name: `inbox-${suffix}`,
				organizationId: inboxOrganizationId,
				deploymentUrl: `inbox-${suffix}.example.test`,
			})
			.returning();
		inboxProjectId = project.id;
		await db
			.insert(tables.projectEmailBinding)
			.values({ projectId: inboxProjectId, inboxAddress: inbox });
	});

	afterAll(async () => {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, inboxOrganizationId));
	});

	test("routes mail to the project without email access", async () => {
		const parsed = inboxNotification(inbox.toUpperCase());
		await recordInboundEmail(parsed);
		expect(await rows(parsed.sesMessageId)).toMatchObject([
			{
				organizationId: inboxOrganizationId,
				projectId: inboxProjectId,
				recipient: inbox,
				status: EmailInboundStatus.RECEIVED,
			},
		]);
	});

	test("ignores unknown inbox addresses", async () => {
		const parsed = inboxNotification(
			`${randomBytes(10).toString("hex")}@in.ploy.email`,
		);
		await recordInboundEmail(parsed);
		expect(await rows(parsed.sesMessageId)).toEqual([]);
	});

	test("refuses to reply or forward from an inbox", async () => {
		const parsed = inboxNotification();
		await recordInboundEmail(parsed);
		const [row] = await rows(parsed.sesMessageId);
		const inboundRow = { ...row, projectId: inboxProjectId };
		expect(
			await errorCode(replyToInboundEmail(inboundRow, { text: "Thanks" })),
		).toBe("invalid_sender");
		expect(
			await errorCode(
				forwardInboundEmail(inboundRow, {
					rcptTo: "team@example.org",
					raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
					headers: {},
				}),
			),
		).toBe("invalid_sender");
	});

	test("drops mail while email is suspended", async () => {
		await db.insert(tables.emailAccess).values({
			organizationId: inboxOrganizationId,
			useCase: "Inbox automation for invoices.",
			status: EmailAccessStatus.SUSPENDED,
		});
		const parsed = inboxNotification();
		await recordInboundEmail(parsed);
		const [row] = await rows(parsed.sesMessageId);
		expect(row.status).toBe(EmailInboundStatus.DROPPED);
		expect(row.error).toContain("suspended");
	});
});

describe("reply and forward", () => {
	async function inbound() {
		const parsed = parseInboundNotification(notification())!;
		await recordInboundEmail(parsed);
		const row = (await rows(parsed.sesMessageId)).find(
			(candidate) => candidate.projectId === projectId,
		)!;
		return { ...row, projectId };
	}

	test("replies from the receiving address, threaded", async () => {
		const row = await inbound();
		const sent = await replyToInboundEmail(row, { text: "On its way!" });
		const message = await db.query.emailMessage.findFirst({
			where: { id: { eq: sent.id } },
		});
		expect(message).toMatchObject({
			fromAddress: `support@${domain}`,
			toAddress: "jane@example.com",
			subject: "Re: Where is my order?",
		});
	});

	test("refuses replies without a body", async () => {
		expect(await errorCode(replyToInboundEmail(await inbound(), {}))).toBe(
			"invalid_request",
		);
	});

	test("forwards from the receiving address", async () => {
		const row = await inbound();
		const raw = new TextEncoder().encode(
			'From: "Jane" <jane@example.com>\r\nSubject: Where is my order?\r\n\r\nHello',
		);
		const sent = await forwardInboundEmail(row, {
			rcptTo: "team@example.org",
			raw,
			headers: { "X-Ticket": "42" },
		});
		const message = await db.query.emailMessage.findFirst({
			where: { id: { eq: sent.id } },
		});
		expect(message).toMatchObject({
			fromAddress: `support@${domain}`,
			toAddress: "team@example.org",
			subject: "Where is my order?",
		});
		expect(
			await errorCode(
				forwardInboundEmail(row, {
					rcptTo: "team@example.org",
					raw,
					headers: { From: "x@y.com" },
				}),
			),
		).toBe("invalid_request");
	});
});

describe("reply relay", () => {
	const forwardRaw = new TextEncoder().encode(
		[
			'From: "Jane" <jane@example.com>',
			`To: support@${domain}`,
			"Cc: other@example.com",
			"References: <older@example.com>",
			"Subject: Where is my order?",
			"",
			"Hello",
		].join("\r\n"),
	);

	async function forwardWithRelay() {
		const parsed = parseInboundNotification(notification())!;
		await recordInboundEmail(parsed);
		const row = (await rows(parsed.sesMessageId)).find(
			(candidate) => candidate.projectId === projectId,
		)!;
		await forwardInboundEmail(
			{ ...row, projectId },
			{
				rcptTo: "Me <me@example.org>",
				raw: forwardRaw,
				headers: {},
				relayReplies: true,
			},
		);
		const relay = await db.query.emailReplyRelay.findFirst({
			where: { projectId: { eq: projectId } },
			orderBy: { createdAt: "desc" },
		});
		return relay!;
	}

	function replyNotification(
		address: string,
		overrides: { from?: string; source?: string; dmarc?: string } = {},
	) {
		const base = notification();
		return parseInboundNotification({
			...base,
			mail: {
				...base.mail,
				source: overrides.source ?? "me@example.org",
				commonHeaders: {
					...base.mail.commonHeaders,
					from: [overrides.from ?? "Me <me@example.org>"],
					subject: "Re: Where is my order?",
				},
			},
			receipt: {
				...base.receipt,
				recipients: [address],
				spfVerdict: { status: "PASS" },
				dmarcVerdict: { status: overrides.dmarc ?? "PASS" },
			},
		})!;
	}

	test("creates a relay that replies as the receiving address", async () => {
		const relay = await forwardWithRelay();
		expect(relay).toMatchObject({
			organizationId,
			sender: `support@${domain}`,
			replier: "me@example.org",
			recipient: '"Jane" <jane@example.com>',
			inReplyTo: "<order-1@example.com>",
			references: "<older@example.com> <order-1@example.com>",
		});
		expect(relay.address).toMatch(
			new RegExp(`^support\\+ploy-[0-9a-f]{20}@${domain.replace(".", "\\.")}$`),
		);
		expect(isReplyRelayAddress(relay.address)).toBe(true);
	});

	test("both Reply and Reply All point only at the relay", async () => {
		const sendRaw = vi.spyOn(emailProvider(), "sendRaw");
		try {
			const relay = await forwardWithRelay();
			const forwarded = sendRaw.mock.calls[0][0];
			expect(forwarded.from).toMatch(/^".+ via Ploy" </);
			expect(forwarded.from).toBe(messageHeader(forwarded.raw, "from"));
			expect(messageHeader(forwarded.raw, "from")).toContain(
				`<${relay.address}>`,
			);
			expect(messageHeader(forwarded.raw, "reply-to")).toBe(relay.address);
			expect(messageHeader(forwarded.raw, "to")).toBe("me@example.org");
			expect(messageHeader(forwarded.raw, "cc")).toBeNull();
		} finally {
			sendRaw.mockRestore();
		}
	});

	test("routes authenticated replies from the forward target", async () => {
		const relay = await forwardWithRelay();
		const parsed = replyNotification(relay.address.toUpperCase());
		await recordInboundEmail(parsed);
		expect(await rows(parsed.sesMessageId)).toMatchObject([
			{
				recipient: relay.address,
				projectId,
				status: EmailInboundStatus.RECEIVED,
				error: null,
			},
		]);
	});

	test("drops replies from anyone else or without authentication", async () => {
		const relay = await forwardWithRelay();
		const stranger = replyNotification(relay.address, {
			from: "mallory@example.net",
			source: "mallory@example.net",
		});
		const spoofed = replyNotification(relay.address, {
			dmarc: "FAIL",
			source: "bounce@mailer.example.net",
		});
		await recordInboundEmail(stranger);
		await recordInboundEmail(spoofed);
		const [strangerRow] = await rows(stranger.sesMessageId);
		const [spoofedRow] = await rows(spoofed.sesMessageId);
		expect(strangerRow.status).toBe(EmailInboundStatus.DROPPED);
		expect(strangerRow.error).toContain("forwarded to");
		expect(spoofedRow.status).toBe(EmailInboundStatus.DROPPED);
		expect(spoofedRow.error).toContain("authentication");
	});

	test("accepts aligned SPF when the domain has no DMARC policy", async () => {
		const relay = await forwardWithRelay();
		const parsed = replyNotification(relay.address, { dmarc: "GRAY" });
		await recordInboundEmail(parsed);
		const [row] = await rows(parsed.sesMessageId);
		expect(row.status).toBe(EmailInboundStatus.RECEIVED);
	});

	test("ignores unknown relay addresses", async () => {
		const unknown = replyNotification(
			`support+ploy-${randomBytes(10).toString("hex")}@${domain}`,
		);
		await recordInboundEmail(unknown);
		expect(await rows(unknown.sesMessageId)).toEqual([]);
	});

	test("relay addresses never expire", async () => {
		const relay = await forwardWithRelay();
		// Rows from before relays stopped expiring still carry a past expiry.
		await db
			.update(tables.emailReplyRelay)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(tables.emailReplyRelay.id, relay.id));
		const parsed = replyNotification(relay.address);
		await recordInboundEmail(parsed);
		const [row] = await rows(parsed.sesMessageId);
		expect(row.status).toBe(EmailInboundStatus.RECEIVED);
	});

	test("relays the reply to the original sender", async () => {
		const relay = await forwardWithRelay();
		const reply = new TextEncoder().encode(
			[
				"From: Me <me@example.org>",
				`To: ${relay.address}`,
				"Subject: Re: Where is my order?",
				"Content-Type: text/plain",
				"",
				"It ships today.",
			].join("\r\n"),
		);
		const accepted = replyNotification(relay.address);
		await recordInboundEmail(accepted);
		const [storedReply] = await rows(accepted.sesMessageId);
		const result = await relayReply(storedReply, reply);
		if (!("sent" in result)) {
			throw new Error(`expected a relayed reply, got ${result.dropped}`);
		}
		const message = await db.query.emailMessage.findFirst({
			where: { id: { eq: result.sent.id } },
		});
		expect(message).toMatchObject({
			fromAddress: `support@${domain}`,
			toAddress: "jane@example.com",
			subject: "Re: Where is my order?",
			inboundId: storedReply.id,
		});
		const updated = await db.query.emailReplyRelay.findFirst({
			where: { id: { eq: relay.id } },
		});
		expect(updated!.references).toContain(result.sent.messageId);
		expect(updated!.inReplyTo).toBe(result.sent.messageId);
	});

	test("tags the subject and removes the tag from the relayed reply", async () => {
		const sendRaw = vi.spyOn(emailProvider(), "sendRaw");
		try {
			const row = await receivedRow();
			await forwardInboundEmail(row, {
				rcptTo: "tag@example.org",
				raw: forwardRaw,
				headers: {},
				relayReplies: true,
				subjectTag: true,
			});
			const forwarded = sendRaw.mock.calls[0][0];
			expect(messageHeader(forwarded.raw, "subject")).toBe(
				"[Jane <jane@example.com>] Where is my order?",
			);
			const relay = (await db.query.emailReplyRelay.findFirst({
				where: { projectId: { eq: projectId } },
				orderBy: { createdAt: "desc" },
			}))!;
			const accepted = replyNotification(relay.address, {
				from: "tag@example.org",
				source: "tag@example.org",
			});
			await recordInboundEmail(accepted);
			const [storedReply] = await rows(accepted.sesMessageId);
			const result = await relayReply(
				storedReply,
				new TextEncoder().encode(
					[
						"From: tag@example.org",
						`To: ${relay.address}`,
						"Subject: Re: [Jane <jane@example.com>] Where is my order?",
						"Content-Type: text/plain",
						"",
						"It ships today.",
					].join("\r\n"),
				),
			);
			if (!("sent" in result)) {
				throw new Error(`expected a relayed reply, got ${result.dropped}`);
			}
			const relayed = sendRaw.mock.calls[1][0];
			expect(messageHeader(relayed.raw, "subject")).toBe(
				"Re: Where is my order?",
			);
			expect(Buffer.from(relayed.raw).toString("latin1")).not.toContain(
				"jane@example.com]",
			);
		} finally {
			sendRaw.mockRestore();
		}
	});

	async function receivedRow() {
		const parsed = parseInboundNotification(notification())!;
		await recordInboundEmail(parsed);
		const row = (await rows(parsed.sesMessageId)).find(
			(candidate) => candidate.projectId === projectId,
		)!;
		return { ...row, projectId };
	}

	test("relays from a tagged receiving address next to its base", async () => {
		const row = await receivedRow();
		await forwardInboundEmail(
			{ ...row, recipient: `support+order-42@${domain}` },
			{
				rcptTo: "tagged@example.org",
				raw: forwardRaw,
				headers: {},
				relayReplies: true,
			},
		);
		const relay = await db.query.emailReplyRelay.findFirst({
			where: { replier: { eq: "tagged@example.org" } },
		});
		expect(relay!.address).toMatch(/^support\+ploy-[0-9a-f]{20}@/);
		expect(relay!.sender).toBe(`support+order-42@${domain}`);
	});

	test("refuses addresses a relay cannot be built from", async () => {
		const row = await receivedRow();
		const forward = (recipient: string) =>
			forwardInboundEmail(
				{ ...row, recipient },
				{
					rcptTo: "me@example.org",
					raw: forwardRaw,
					headers: {},
					relayReplies: true,
				},
			);
		expect(await errorCode(forward(`${"a".repeat(50)}@${domain}`))).toBe(
			"invalid_request",
		);
		expect(await errorCode(forward(`+team@${domain}`))).toBe("invalid_request");
	});

	test("removes the relay when the forward is refused", async () => {
		await db.insert(tables.emailSuppression).values({
			organizationId,
			email: "blocked@example.org",
			reason: EmailSuppressionReason.MANUAL,
		});
		const row = await receivedRow();
		expect(
			await errorCode(
				forwardInboundEmail(row, {
					rcptTo: "blocked@example.org",
					raw: forwardRaw,
					headers: {},
					relayReplies: true,
				}),
			),
		).toBe("recipient_suppressed");
		expect(
			await db.query.emailReplyRelay.findFirst({
				where: { replier: { eq: "blocked@example.org" } },
			}),
		).toBeUndefined();
	});

	test("never routes a relay-shaped address through a wildcard", async () => {
		const [route] = await db
			.insert(tables.emailRoute)
			.values({ organizationId, projectId, pattern: `*@${domain}` })
			.returning();
		const parsed = replyNotification(
			`team+ploy-${randomBytes(10).toString("hex")}@${domain}`,
		);
		await recordInboundEmail(parsed);
		await db
			.delete(tables.emailRoute)
			.where(eq(tables.emailRoute.id, route.id));
		expect(await rows(parsed.sesMessageId)).toEqual([]);
	});

	test("revokes a relay when its original receiving route is removed", async () => {
		const relay = await forwardWithRelay();
		const route = await db.query.emailRoute.findFirst({
			where: { organizationId, projectId, pattern: `support@${domain}` },
		});
		await db
			.delete(tables.emailRoute)
			.where(eq(tables.emailRoute.id, route!.id));
		try {
			const parsed = replyNotification(relay.address);
			await recordInboundEmail(parsed);
			expect(await rows(parsed.sesMessageId)).toEqual([]);
		} finally {
			await db.insert(tables.emailRoute).values(route!);
		}
	});

	test("revokes a relay when its project moves to another organization", async () => {
		const relay = await forwardWithRelay();
		const [other] = await db
			.insert(tables.organization)
			.values({ name: `Relay transfer ${suffix}` })
			.returning();
		await db
			.update(tables.project)
			.set({ organizationId: other.id })
			.where(eq(tables.project.id, projectId));
		try {
			const parsed = replyNotification(relay.address);
			await recordInboundEmail(parsed);
			expect(await rows(parsed.sesMessageId)).toEqual([]);
			expect(
				await relayReply(
					{ organizationId, recipient: relay.address },
					forwardRaw,
				),
			).toEqual({ dropped: "The reply address is no longer active." });
		} finally {
			await db
				.update(tables.project)
				.set({ organizationId })
				.where(eq(tables.project.id, projectId));
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, other.id));
		}
	});

	test("does not relay automatic replies or replies for another organization", async () => {
		const relay = await forwardWithRelay();
		const vacation = new TextEncoder().encode(
			"Auto-Submitted: auto-replied\r\nSubject: Out of office\r\n\r\nAway",
		);
		expect(
			await relayReply({ organizationId, recipient: relay.address }, vacation),
		).toEqual({ dropped: "Automatic replies are not relayed." });
		expect(
			await relayReply(
				{ organizationId: "someone-else", recipient: relay.address },
				forwardRaw,
			),
		).toEqual({ dropped: "The reply address is no longer active." });
	});
});

describe("relay bookkeeping", () => {
	test("returns the sent reply even when the relay update fails", async () => {
		const [relay] = await db
			.insert(tables.emailReplyRelay)
			.values({
				organizationId,
				projectId,
				address: `support+ploy-${randomBytes(10).toString("hex")}@${domain}`,
				sender: `support@${domain}`,
				replier: "me@example.org",
				recipient: "bookkeeping@example.com",
			})
			.returning();
		const originalUpdate = db.update.bind(db);
		const update = vi.spyOn(db, "update").mockImplementation((table) => {
			if (table === tables.emailReplyRelay) {
				throw new Error("Relay bookkeeping unavailable");
			}
			return originalUpdate(table);
		});
		try {
			const result = await relayReply(
				{ organizationId, recipient: relay.address },
				new TextEncoder().encode("Subject: Re: Help\r\n\r\nShips today"),
			);
			expect(result).toHaveProperty("sent.id");
			expect(update).toHaveBeenCalledWith(tables.emailReplyRelay);
		} finally {
			update.mockRestore();
		}
	});
});
