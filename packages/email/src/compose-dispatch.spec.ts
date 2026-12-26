import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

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
	eq,
	tables,
	EmailDomainKind,
	EmailDomainStatus,
	RequestLogs,
} from "@meetploy/db";
import { exactColumns } from "@meetploy/db/testing/exact-columns";

import { composeInboundEmail } from "./compose.js";

import type * as Quotas from "./quotas.js";
import type * as DnsPromises from "node:dns/promises";

const { sendRawEmail, resolveTxt } = vi.hoisted(() => ({
	sendRawEmail: vi.fn(),
	resolveTxt: vi.fn(),
}));
const consumeDailyQuota = vi.hoisted(() => vi.fn());
vi.mock("./quotas.js", async (importOriginal) => ({
	...(await importOriginal<typeof Quotas>()),
	consumeDailyQuota,
}));
vi.mock("./send.js", () => ({ sendRawEmail }));
vi.mock("node:dns/promises", async (importOriginal) => ({
	...(await importOriginal<typeof DnsPromises>()),
	resolveTxt,
}));
const require = createRequire(import.meta.url);
const { dkimSign } = require("mailauth/lib/dkim/sign.js") as {
	dkimSign: (raw: Buffer, options: unknown) => Promise<{ signatures: string }>;
};

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const suffix = randomBytes(6).toString("hex");
const domain = "compose-" + suffix + ".test";
const config = {
	receive: "compose@" + domain,
	from: "Support <support@" + domain + ">",
	senders: ["owner@example.com"],
	format: "plain-utf8-quoted-printable" as const,
};
let organizationId: string;
let projectId: string;
async function incoming(
	messageId = randomBytes(8).toString("hex"),
	sign = true,
	recipient = config.receive,
) {
	const raw = Buffer.from(
		"From: owner@example.com\r\nTo: " +
			config.receive +
			"\r\nSubject: [to:customer@customer.test] Hello\r\nDate: " +
			new Date().toUTCString() +
			"\r\nMessage-ID: <" +
			messageId +
			"@example.com>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPrivate transport, public Caf=C3=A9 body.\r\n",
	);
	const { signatures } = await dkimSign(raw, {
		// Without signTime the signer reads the clock twice, so a second ticking over
		// between the two reads yields an invalid signature.
		signTime: new Date(),
		headerList: "from:to:subject:date:message-id",
		signatureData: [
			{
				signingDomain: "example.com",
				selector: "compose",
				privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
			},
		],
	});
	const [row] = await db
		.insert(tables.emailInbound)
		.values({
			organizationId,
			projectId,
			recipient,
			sesMessageId: randomBytes(12).toString("hex"),
			envelopeFrom: "owner@example.com",
			s3Bucket: "test",
			s3Key: "test",
		})
		.returning();
	return {
		row,
		raw: sign ? Buffer.concat([Buffer.from(signatures), raw]) : raw,
	};
}
beforeAll(async () => {
	const [org] = await db
		.insert(tables.organization)
		.values({ name: "Compose test " + suffix })
		.returning();
	organizationId = org.id;
	const [project] = await db
		.insert(tables.project)
		.values({
			organizationId,
			name: "compose-" + suffix,
			deploymentUrl: domain,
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
	await db.insert(tables.emailRoute).values(
		["support@" + domain, config.receive].map((pattern) => ({
			organizationId,
			projectId,
			pattern,
		})),
	);
	await db
		.insert(tables.projectEmailBinding)
		.values({ projectId, compose: config });
});
afterAll(async () => {
	if (organizationId) {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}
});
beforeEach(() => {
	consumeDailyQuota.mockReset().mockResolvedValue(true);
	sendRawEmail.mockReset().mockResolvedValue({
		id: "outgoing",
		providerMessageId: "provider-id",
		messageId: "public-id",
	});
	resolveTxt.mockResolvedValue([
		[
			"v=DKIM1; k=rsa; p=" +
				keys.publicKey
					.export({ type: "spki", format: "der" })
					.toString("base64"),
		],
	]);
});
describe("compose durable dispatch", () => {
	test("a signed new message dispatches once, including across separate SES deliveries", async () => {
		const first = await incoming("replay");
		expect(await composeInboundEmail(first.row, first.raw)).toHaveProperty(
			"sent",
		);
		const second = await incoming("replay");
		expect(await composeInboundEmail(second.row, second.raw)).toHaveProperty(
			"dropped",
		);
		expect(sendRawEmail).toHaveBeenCalledTimes(1);
		expect(sendRawEmail.mock.calls[0][0].from).toBe(config.from);
		const [claim] = await db.query.emailComposeDispatch.findMany({
			where: { inboundId: first.row.id },
		});
		expect(claim.status).toBe("sent");
	});
	test("a claim tells no exact time while request logs are off", async () => {
		const setting = (requestLogs: RequestLogs) =>
			db
				.update(tables.project)
				.set({ requestLogs })
				.where(eq(tables.project.id, projectId));
		const claimOf = async (messageId: string) => {
			const { row, raw } = await incoming(messageId);
			expect(await composeInboundEmail(row, raw)).toHaveProperty("sent");
			const claim = await db.query.emailComposeDispatch.findFirst({
				where: { inboundId: row.id },
			});
			return claim && exactColumns(claim);
		};
		expect(await claimOf("full")).toEqual(["createdAt", "id"]);
		await setting(RequestLogs.OFF);
		try {
			expect(await claimOf("off")).toEqual([]);
		} finally {
			await setting(RequestLogs.FULL);
		}
	});
	test("concurrent duplicate deliveries share one durable claim", async () => {
		const first = await incoming("race");
		const second = await incoming("race");
		const results = await Promise.all([
			composeInboundEmail(first.row, first.raw),
			composeInboundEmail(second.row, second.raw),
		]);
		expect(results.filter((result) => result && "sent" in result)).toHaveLength(
			1,
		);
		expect(sendRawEmail).toHaveBeenCalledTimes(1);
	});
	test("ambiguous send failure is permanently claimed rather than automatically retried", async () => {
		sendRawEmail.mockRejectedValue(new Error("SES timed out after accepting"));
		const first = await incoming("ambiguous");
		expect(await composeInboundEmail(first.row, first.raw)).toHaveProperty(
			"dropped",
		);
		sendRawEmail.mockResolvedValue({
			id: "outgoing",
			providerMessageId: "provider-id",
			messageId: "public-id",
		});
		expect(await composeInboundEmail(first.row, first.raw)).toHaveProperty(
			"dropped",
		);
		expect(sendRawEmail).toHaveBeenCalledTimes(1);
		expect(
			(
				await db.query.emailComposeDispatch.findFirst({
					where: { inboundId: first.row.id },
				})
			)?.status,
		).toBe("failed");
	});
	test("forged email cannot send and cannot create a claim", async () => {
		const first = await incoming("forged", false);
		// History names the failed check instead of one catch-all reason.
		expect(await composeInboundEmail(first.row, first.raw)).toEqual({
			dropped:
				"Compose refused: Aligned DKIM signature required: the message is not DKIM-signed.",
		});
		expect(sendRawEmail).not.toHaveBeenCalled();
		expect(
			await db.query.emailComposeDispatch.findFirst({
				where: { inboundId: first.row.id },
			}),
		).toBeUndefined();
	});
	test("normal support mail stays on the existing worker and private reply relay path", async () => {
		const first = await incoming("support", true, "support@" + domain);
		expect(await composeInboundEmail(first.row, first.raw)).toBeNull();
		expect(sendRawEmail).not.toHaveBeenCalled();
	});
	test("compose aliases cannot bypass the exact receiving address", async () => {
		const first = await incoming("alias", true, "compose+tag@" + domain);
		expect(await composeInboundEmail(first.row, first.raw)).toHaveProperty(
			"dropped",
		);
		expect(sendRawEmail).not.toHaveBeenCalled();
	});
	test("limits are fail-closed and replays do not consume more quota", async () => {
		const first = await incoming("quota");
		await composeInboundEmail(first.row, first.raw);
		await composeInboundEmail(first.row, first.raw);
		expect(consumeDailyQuota).toHaveBeenCalledTimes(1);
		consumeDailyQuota.mockResolvedValue(false);
		sendRawEmail.mockClear();
		const another = await incoming("over-quota");
		expect(await composeInboundEmail(another.row, another.raw)).toHaveProperty(
			"dropped",
		);
		expect(sendRawEmail).not.toHaveBeenCalled();
	});
	test("removing the explicit toggle disables compose independently of forwarding", async () => {
		await db
			.update(tables.projectEmailBinding)
			.set({ compose: null })
			.where(eq(tables.projectEmailBinding.projectId, projectId));
		const first = await incoming("disabled");
		expect(await composeInboundEmail(first.row, first.raw)).toBeNull();
		expect(sendRawEmail).not.toHaveBeenCalled();
	});
});
