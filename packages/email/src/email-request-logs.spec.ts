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
	closeDatabase,
	db,
	EmailAccessStatus,
	EmailInboundStatus,
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	ProjectStatus,
	RequestLogs,
	sql,
	tables,
} from "@meetploy/db";
import { exactColumns } from "@meetploy/db/testing/exact-columns";
import { fullHour } from "@meetploy/shared";

import { hashedMessageId } from "./anonymous-email.js";
import { processEmailDeliveryNotifications } from "./delivery-failures.js";
import { provisionPlatformDomain } from "./domains.js";
import { handleSesEvent, type SesEvent } from "./events.js";
import { recordInboundEmail } from "./inbound.js";
import { setEmailProvider } from "./providers/index.js";
import { createLogProvider } from "./providers/local.js";
import { relayReply } from "./reply-relay.js";
import { listBlockedAddresses } from "./reputation.js";
import { sendEmail } from "./send.js";
import { liftOwnBlock } from "./suppression-lifts.js";
import { forwardInboundEmail } from "./worker-inbound.js";

import type { EmailProvider } from "./providers/types.js";

// Notices of every organization are sent by one job.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});
// The provider takes one notice a second, and limits last for hours.
vi.mock("@meetploy/cache", () => ({
	consumeRateLimit: async () => ({ allowed: true }),
	redisClient: { set: async () => "OK", eval: async () => 1 },
}));

const HOUR = 3_600_000;
const BUCKET = "inbound-bucket";

interface Project {
	organizationId: string;
	projectId: string;
	address: string;
}

let off: Project;
let full: Project;
let userId: string;
let provider: EmailProvider;
/** What the provider calls the emails it accepted; contains the time. */
let providerIds: string[];
let sequence = 0;

const nextProviderId = () => {
	const id = `0100${Date.now().toString(16).padStart(12, "0")}-${String(++sequence)}`;
	providerIds.push(id);
	return id;
};

async function seed(name: string, requestLogs: RequestLogs): Promise<Project> {
	const organizationId = `org-${name}`;
	const projectId = `project-${name}`;
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: organizationId });
	await db.insert(tables.project).values({
		id: projectId,
		name: projectId,
		organizationId,
		deploymentUrl: `${projectId}.example.test`,
		requestLogs,
	});
	await db.insert(tables.userOrganization).values({ userId, organizationId });
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Tests",
		status: EmailAccessStatus.APPROVED,
	});
	await provisionPlatformDomain(organizationId, `mail-${name}`);
	const address = `support@mail-${name}.ploy.email`;
	await db
		.insert(tables.emailRoute)
		.values({ organizationId, projectId, pattern: address });
	return { organizationId, projectId, address };
}

const send = async (project: Project, to: string | string[]) =>
	await sendEmail({
		organizationId: project.organizationId,
		projectId: project.projectId,
		purpose: EmailPurpose.AUTH,
		from: project.address,
		to,
		subject: "Your code",
		html: "",
		text: "123456",
	});

const messages = async () =>
	await db.query.emailMessage.findMany({ orderBy: { toAddress: "asc" } });
const blocks = async () => await db.query.emailSuppression.findMany();
const inbounds = async () => await db.query.emailInbound.findMany();
const notices = async () => await db.query.emailDeliveryNotification.findMany();

async function event(
	messageId: string,
	to: string,
	eventType = "Bounce",
	tags?: Record<string, string>,
) {
	const value: SesEvent = {
		eventType,
		mail: {
			messageId,
			tags:
				tags &&
				Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, [v]])),
		},
		bounce: {
			bounceType: "Permanent",
			bouncedRecipients: [{ emailAddress: to, diagnosticCode: "550" }],
		},
		complaint: { complainedRecipients: [{ emailAddress: to }] },
		delivery: { recipients: [to] },
	};
	await handleSesEvent(value);
}

async function receive(project: Project, recipient = project.address) {
	const sesMessageId = `received-${String(++sequence)}`;
	const notification = {
		sesMessageId,
		source: "jane@example.net",
		recipients: [recipient],
		from: "jane@example.net",
		replyTo: null,
		messageId: "<order-1@example.net>",
		subject: "Where is my order?",
		bucket: BUCKET,
		objectKey: `inbound/${sesMessageId}`,
		spam: false,
		virus: false,
		sesReceivedAt: new Date(),
		failureNotificationsAllowed: true,
		spf: "PASS",
		dmarc: "PASS",
	};
	await recordInboundEmail(notification);
	await recordInboundEmail(notification);
	const rows = (await inbounds()).filter(
		(row) => row.sesMessageId === sesMessageId,
	);
	expect(rows).toHaveLength(1);
	return { ...rows[0], projectId: project.projectId };
}

const forward = async (
	row: Awaited<ReturnType<typeof receive>>,
	relayReplies = false,
) =>
	await forwardInboundEmail(row, {
		rcptTo: "owner@example.org",
		raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
		headers: {},
		relayReplies,
	});

const setLogs = async (project: Project, requestLogs: RequestLogs) =>
	await db
		.update(tables.project)
		.set({ requestLogs })
		.where(eq(tables.project.id, project.projectId));

beforeAll(async () => {
	vi.stubEnv("EMAIL_INBOUND_BUCKET", BUCKET);
	const [user] = await db
		.insert(tables.user)
		.values({ name: "Owner", email: "owner@example.com", emailVerified: true })
		.returning();
	userId = user.id;
	off = await seed("off", RequestLogs.OFF);
	full = await seed("full", RequestLogs.FULL);
});

beforeEach(async () => {
	await db.delete(tables.emailDeliveryNotification);
	await db.delete(tables.emailMessage);
	await db.delete(tables.emailInbound);
	await db.delete(tables.emailReplyRelay);
	await db.delete(tables.emailSuppression);
	await db.delete(tables.emailSuppressionLift);
	await setLogs(off, RequestLogs.OFF);
	providerIds = [];
	const accept = async () => {
		const messageId = nextProviderId();
		return { messageId, headerMessageId: `<${messageId}@example.test>` };
	};
	provider = {
		...createLogProvider(),
		send: vi.fn(accept),
		sendRaw: vi.fn(accept),
		sendBounce: vi.fn(accept),
	};
	setEmailProvider(provider);
});

afterAll(async () => {
	setEmailProvider(null);
	vi.unstubAllEnvs();
	await closeDatabase();
	await database.drop();
});

describe("an email a project with request logs off sends", () => {
	test("tells the full hour, also in the id of the provider", async () => {
		const sent = await send(off, ["a@example.net", "b@example.net"]);
		const rows = await messages();
		expect(rows.map(exactColumns)).toEqual([[], []]);
		expect(sent.ids.sort()).toEqual(rows.map(({ id }) => id).sort());
		expect(rows[0]).toMatchObject({
			status: EmailMessageStatus.SENT,
			createdAt: fullHour(Date.now()),
			providerMessageId: hashedMessageId(providerIds[0]),
		});
		expect(JSON.stringify(rows)).not.toContain(providerIds[0]);
		// Replies quote it, and the app may need it.
		expect(sent.messageId).toContain(providerIds[0]);
	});

	test.each(["Delivery", "Bounce", "Complaint", "Reject"])(
		"stays so after the event %s",
		async (eventType) => {
			await send(off, ["a@example.net", "b@example.net"]);
			await event(providerIds[0], "a@example.net", eventType);
			const [a, b] = await messages();
			expect(a.status).not.toBe(EmailMessageStatus.SENT);
			expect([a, b].map(exactColumns)).toEqual([[], []]);
			expect(JSON.stringify([a, b])).not.toContain(providerIds[0]);
			expect((await blocks()).map(exactColumns)).toEqual(
				["Bounce", "Complaint"].includes(eventType) ? [[]] : [],
			);
		},
	);

	test("is found by an event that is faster than the provider's answer", async () => {
		provider.send = async ({ tags, to }) => {
			const messageId = nextProviderId();
			await event(messageId, to[0], "Bounce", tags);
			return { messageId, headerMessageId: `<${messageId}>` };
		};
		await send(off, "a@example.net");
		const [message] = await messages();
		expect(message).toMatchObject({
			status: EmailMessageStatus.BOUNCED,
			providerMessageId: hashedMessageId(providerIds[0]),
		});
		expect(exactColumns(message)).toEqual([]);
	});

	test("stays so if the provider refuses it", async () => {
		provider.send = async () => {
			throw new Error("down");
		};
		await expect(send(off, "a@example.net")).rejects.toThrow();
		const [message] = await messages();
		expect(message.status).toBe(EmailMessageStatus.FAILED);
		expect(exactColumns(message)).toEqual([]);
	});

	test("stays so when its project is deleted before the event", async () => {
		const gone = await seed("gone", RequestLogs.OFF);
		await send(gone, "a@example.net");
		await db
			.delete(tables.project)
			.where(eq(tables.project.id, gone.projectId));
		await event(providerIds[0], "a@example.net");
		const [message] = await messages();
		expect(message).toMatchObject({
			projectId: null,
			status: EmailMessageStatus.BOUNCED,
		});
		expect(exactColumns(message)).toEqual([]);
		expect(message.providerMessageId).toBe(hashedMessageId(providerIds[0]));
		expect((await blocks()).map(exactColumns)).toEqual([[]]);
	});

	test("does not get another exact time after the setting was turned off", async () => {
		await setLogs(off, RequestLogs.FULL);
		await send(off, "a@example.net");
		await setLogs(off, RequestLogs.OFF);
		await event(providerIds[0], "a@example.net");
		const [message] = await messages();
		expect(message.status).toBe(EmailMessageStatus.BOUNCED);
		// Both are replaced when the stored data of the project is deleted.
		expect(exactColumns(message)).toEqual(["createdAt", "id"]);
		expect(message.providerMessageId).toBe(hashedMessageId(providerIds[0]));
		expect((await blocks()).map(exactColumns)).toEqual([[]]);
	});
});

describe("a block after a bounce with request logs off", () => {
	const lift = async () =>
		await liftOwnBlock(off.organizationId, "a@example.net", {
			userId,
			viaToken: false,
		});
	const listed = async () =>
		(await listBlockedAddresses(off.organizationId)).addresses;

	/** Lets time pass for the email and its block. */
	const pass = async (hours: number) => {
		for (const table of ["email_message", "email_suppression"]) {
			await db.execute(sql`
				update ${sql.identifier(table)}
				set created_at = created_at - make_interval(hours => ${hours})`);
		}
	};

	test("can be lifted, and comes back in the same hour", async () => {
		await send(off, "a@example.net");
		await event(providerIds[0], "a@example.net");
		expect(await listed()).toMatchObject([
			{ email: "a@example.net", lift: { status: "available" } },
		]);
		await lift();
		expect(await blocks()).toEqual([]);

		await send(off, "a@example.net");
		await event(providerIds[1], "a@example.net");
		expect(await blocks()).toMatchObject([
			{ email: "a@example.net", reason: EmailSuppressionReason.BOUNCE },
		]);
		expect(await listed()).toMatchObject([
			{ email: "a@example.net", bounces: 2, lift: { status: "waiting" } },
		]);
	});

	test("does not come back for a late event of an earlier hour", async () => {
		await send(off, "a@example.net");
		await send(off, "a@example.net");
		await event(providerIds[0], "a@example.net");
		await pass(2);
		await lift();
		await event(providerIds[1], "a@example.net");
		expect(await blocks()).toEqual([]);
		expect(await listed()).toEqual([]);
	});
});

describe("an email a project with request logs off receives", () => {
	test("has an exact time only for its next attempt", async () => {
		const row = await receive(off);
		expect(row).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			createdAt: fullHour(Date.now()),
			sesReceivedAt: fullHour(Date.now()),
		});
		expect(exactColumns(row)).toEqual(["nextAttemptAt"]);
	});

	test("has none left when forwarding it fails later", async () => {
		const row = await receive(off);
		await forward(row);
		await event(providerIds[0], "owner@example.org");
		const [failed] = await inbounds();
		expect(failed.status).toBe(EmailInboundStatus.FAILED);
		expect(exactColumns(failed)).toEqual([]);
		expect((await messages()).map(exactColumns)).toEqual([[]]);

		const waiting = await notices();
		expect(waiting.map(({ kind }) => kind).sort()).toEqual([
			"owner_alert",
			"sender_failure",
		]);
		expect(waiting.map(exactColumns)).toEqual([
			["nextAttemptAt"],
			["nextAttemptAt"],
		]);
		await processEmailDeliveryNotifications();
		const sent = await notices();
		expect(sent.map(({ status }) => status)).toEqual(["sent", "sent"]);
		expect(sent.map(exactColumns)).toEqual([[], []]);
		const history = await messages();
		expect(history.map(exactColumns)).toEqual([[], [], []]);
		expect(providerIds).toHaveLength(3);
		for (const id of providerIds) {
			expect(JSON.stringify([sent, history])).not.toContain(id);
		}
	});

	test("is rounded by a late failure if it came in before", async () => {
		await setLogs(off, RequestLogs.FULL);
		await forward(await receive(off));
		await setLogs(off, RequestLogs.OFF);
		await event(providerIds[0], "owner@example.org");
		const [failed] = await inbounds();
		expect(failed.status).toBe(EmailInboundStatus.FAILED);
		expect(exactColumns(failed)).toEqual(["id"]);
	});

	test("can be answered through a relay without telling when", async () => {
		await forward(await receive(off), true);
		const [relay] = await db.query.emailReplyRelay.findMany();
		expect(exactColumns(relay)).toEqual([]);
		const result = await relayReply(
			{ organizationId: off.organizationId, recipient: relay.address },
			new TextEncoder().encode("Subject: Re: Hi\r\n\r\nThanks"),
		);
		expect(result).toHaveProperty("sent");
		const [answered] = await db.query.emailReplyRelay.findMany();
		expect(answered.inReplyTo).not.toBe(relay.inReplyTo);
		expect(exactColumns(answered)).toEqual([]);
	});
});

describe("a notice about a project with request logs off", () => {
	const sendBounce = () => vi.mocked(provider.sendBounce!);

	async function failForwarded(): Promise<void> {
		await forward(await receive(off));
		await event(providerIds[0], "owner@example.org");
		await db
			.delete(tables.emailDeliveryNotification)
			.where(eq(tables.emailDeliveryNotification.kind, "owner_alert"));
	}

	test("keeps the time of its next attempt, but not after it", async () => {
		await failForwarded();
		sendBounce().mockRejectedValueOnce(
			Object.assign(new Error("slow down"), {
				name: "ThrottlingException",
				$metadata: { httpStatusCode: 400, attempts: 1 },
			}),
		);
		await processEmailDeliveryNotifications();
		const [waiting] = await notices();
		expect(waiting).toMatchObject({ status: "pending", attempts: 1 });
		expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
		expect(exactColumns(waiting)).toEqual(["nextAttemptAt"]);

		await db.execute(sql`
			update email_delivery_notification
			set next_attempt_at = next_attempt_at - interval '1 minute'`);
		sendBounce().mockRejectedValueOnce(new Error("connection reset"));
		await processEmailDeliveryNotifications();
		const [failed] = await notices();
		expect(failed.status).toBe("failed");
		expect(exactColumns(failed)).toEqual([]);
	});

	test("has no exact time left if the worker stops while it is sent", async () => {
		await failForwarded();
		let during: unknown[] = [];
		sendBounce().mockImplementationOnce(async () => {
			during = (await notices()).map((row) => [row.status, exactColumns(row)]);
			return { messageId: nextProviderId() };
		});
		await processEmailDeliveryNotifications();
		expect(during).toEqual([["sending", []]]);
	});

	test("has none left if it is not sent at all", async () => {
		await failForwarded();
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, off.projectId));
		try {
			await processEmailDeliveryNotifications();
		} finally {
			await db
				.update(tables.project)
				.set({ status: ProjectStatus.ACTIVE })
				.where(eq(tables.project.id, off.projectId));
		}
		const [suppressed] = await notices();
		expect(suppressed.status).toBe("suppressed");
		expect(exactColumns(suppressed)).toEqual([]);
	});
});

describe("email of a project with request logs full", () => {
	test("is stored as before", async () => {
		const before = Date.now();
		await send(full, "a@example.net");
		await event(providerIds[0], "a@example.net");
		const [message] = await messages();
		expect(message.providerMessageId).toBe(providerIds[0]);
		expect(exactColumns(message)).toEqual(["createdAt", "id", "updatedAt"]);
		expect(message.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
		expect((await blocks()).map(exactColumns)).toEqual([["createdAt", "id"]]);

		const row = await receive(full);
		expect(exactColumns(row)).toEqual([
			"createdAt",
			"id",
			"nextAttemptAt",
			"sesReceivedAt",
			"updatedAt",
		]);
		await forward(row, true);
		await event(providerIds[1], "owner@example.org");
		const [failed] = await inbounds();
		expect(failed).toMatchObject({
			status: EmailInboundStatus.FAILED,
			createdAt: row.createdAt,
			sesReceivedAt: row.sesReceivedAt,
			nextAttemptAt: null,
		});
		await processEmailDeliveryNotifications();
		for (const notice of await notices()) {
			expect(notice.status).toBe("sent");
			expect(providerIds).toContain(notice.providerMessageId);
			expect(notice.sentAt?.getTime()).toBeGreaterThanOrEqual(before);
			expect(exactColumns(notice)).toEqual([
				"createdAt",
				"id",
				"nextAttemptAt",
				"sentAt",
				"updatedAt",
			]);
		}
		expect(
			(await db.query.emailReplyRelay.findMany()).map(exactColumns),
		).toEqual([["createdAt", "id", "updatedAt"]]);
	});

	test("keeps the times of a notice that failed", async () => {
		await forward(await receive(full));
		await event(providerIds[0], "owner@example.org");
		const before = await notices();
		vi.mocked(provider.sendBounce!).mockRejectedValue(new Error("reset"));
		vi.mocked(provider.send).mockRejectedValue(new Error("reset"));
		await processEmailDeliveryNotifications();
		for (const notice of await notices()) {
			const { createdAt } = before.find(({ id }) => id === notice.id)!;
			expect(notice).toMatchObject({ status: "failed", createdAt });
			expect(notice.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
		}
	});

	test("still tells a late bounce from a new one exactly", async () => {
		await send(full, "a@example.net");
		await send(full, "a@example.net");
		await event(providerIds[0], "a@example.net");
		const lift = await liftOwnBlock(full.organizationId, "a@example.net", {
			userId,
			viaToken: false,
		});
		expect(lift.createdAt.getTime() % HOUR).not.toBe(0);
		await event(providerIds[1], "a@example.net");
		expect(await blocks()).toEqual([]);
		await send(full, "a@example.net");
		await event(providerIds[2], "a@example.net");
		expect(await blocks()).toHaveLength(1);
	});
});
