import { randomBytes } from "node:crypto";

import {
	afterAll,
	afterEach,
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
	EmailDmarcPolicy,
	EmailInboundStatus,
	EmailPurpose,
	eq,
	sql,
	tables,
} from "@meetploy/db";

import { composeInboundEmail } from "./compose.js";
import {
	addCustomDomain,
	emailDomainVerification,
	refreshEmailDomain,
	setEmailDomainReceiving,
} from "./domains.js";
import { recordInboundEmail } from "./inbound.js";
import { setEmailProvider } from "./providers/index.js";
import {
	consumeDailyQuota,
	consumeRecipientQuota,
	reserveDailyQuota,
} from "./quotas.js";
import { createReplyRelay, relayReply } from "./reply-relay.js";
import { sendEmail, sendRawEmail } from "./send.js";
import { forwardInboundEmail, replyToInboundEmail } from "./worker-inbound.js";
import { sendWorkerEmail } from "./worker-send.js";

import type { EmailDomainRow } from "./domains.js";
import type { EmailProvider } from "./providers/types.js";
import type * as Quotas from "./quotas.js";

vi.mock("./dns-check.js", () => ({
	checkEmailDnsRecords: (_domain: string, records: unknown[]) =>
		Promise.resolve(
			records.map(() => ({ status: "ok", found: [], hint: null })),
		),
}));
vi.mock("./quotas.js", async (importOriginal) => {
	const actual = await importOriginal<typeof Quotas>();
	return {
		...actual,
		consumeDailyQuota: vi.fn(actual.consumeDailyQuota),
		consumeRecipientQuota: vi.fn(actual.consumeRecipientQuota),
		reserveDailyQuota: vi.fn(actual.reserveDailyQuota),
	};
});

const suffix = randomBytes(6).toString("hex");
const parent = `receive-only-${suffix}.example.test`;
const child = `in.${parent}`;
const alias = `alias@${child}`;
const bucket = `receive-only-${suffix}`;
const raw = new TextEncoder().encode(
	"From: sender@example.net\r\nSubject: Hi\r\n\r\nHello",
);
const GATE = "EMAIL_RECEIVE_ONLY_ORGANIZATIONS";
const refused = { code: "sender_not_allowed", status: 403 };

const accepted = { messageId: "ses", headerMessageId: "<ses@example.test>" };
const provider = {
	name: "stub",
	verifiesDomains: true,
	send: vi.fn(() => Promise.resolve(accepted)),
	sendRaw: vi.fn(() => Promise.resolve(accepted)),
	sendBounce: vi.fn(() => Promise.resolve({ messageId: "bounce" })),
	ensureTenant: vi.fn(() => Promise.resolve()),
	createDomainIdentity: vi.fn(),
	getDomainIdentityStatus: vi.fn(),
	deleteDomainIdentity: vi.fn(() => Promise.resolve()),
	getSuppression: vi.fn(() => Promise.resolve(null)),
	removeSuppression: vi.fn(() => Promise.resolve()),
} satisfies EmailProvider;

let organizationId: string;
let projectId: string;
let otherProjectId: string;
let atRegistration: EmailDomainRow | undefined;

async function domainRow(domain = child): Promise<EmailDomainRow> {
	const row = await db.query.emailDomain.findFirst({
		where: { domain: { eq: domain } },
	});
	if (!row) {
		throw new Error(`Missing domain ${domain}`);
	}
	return row;
}

async function receive(recipient: string) {
	const sesMessageId = randomBytes(12).toString("hex");
	await recordInboundEmail({
		sesMessageId,
		sesReceivedAt: new Date(),
		failureNotificationsAllowed: true,
		source: "sender@example.net",
		recipients: [recipient],
		from: "sender@example.net",
		replyTo: null,
		messageId: "<original@example.net>",
		subject: "Hi",
		bucket,
		objectKey: `inbound/${sesMessageId}`,
		spam: false,
		virus: false,
		spf: "PASS",
		dmarc: "PASS",
	});
	const row = await db.query.emailInbound.findFirst({
		where: { sesMessageId },
	});
	if (!row) {
		throw new Error(`${recipient} did not receive`);
	}
	return row;
}

/** Receives at an address routed to `expected`, as stored. */
async function receiveRouted(recipient: string, expected = projectId) {
	const row = await receive(recipient);
	expect(row.projectId).toBe(expected);
	if (row.projectId === null) {
		throw new Error(`${recipient} is not routed`);
	}
	return { ...row, projectId: row.projectId };
}

/** Nothing was spent, stored or handed to the provider. */
async function expectNoEffects() {
	expect(provider.send).not.toHaveBeenCalled();
	expect(provider.sendRaw).not.toHaveBeenCalled();
	expect(consumeDailyQuota).not.toHaveBeenCalled();
	expect(consumeRecipientQuota).not.toHaveBeenCalled();
	expect(reserveDailyQuota).not.toHaveBeenCalled();
	expect(
		await db.query.emailMessage.findMany({ where: { organizationId } }),
	).toEqual([]);
	expect(
		await db.query.emailComposeDispatch.findMany({ where: { projectId } }),
	).toEqual([]);
}

beforeAll(async () => {
	vi.stubEnv("EMAIL_INBOUND_BUCKET", bucket);
	setEmailProvider(provider);
	provider.createDomainIdentity.mockImplementation(async (domain: string) => {
		atRegistration = await domainRow(domain);
		return { dkimTokens: ["tok"], mailFromDomain: `bounce.${domain}` };
	});
	provider.getDomainIdentityStatus.mockResolvedValue({
		verified: true,
		dkim: "success",
		mailFrom: "success",
		error: null,
	});

	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Receive only ${suffix}` })
		.returning();
	organizationId = organization.id;
	vi.stubEnv(GATE, organizationId);
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Receive-only aliases next to transactional mail.",
		status: EmailAccessStatus.APPROVED,
	});
	const projects = await db
		.insert(tables.project)
		.values(
			["one", "two"].map((name) => ({
				organizationId,
				name: `${name}-${suffix}`,
				deploymentUrl: `${name}-${suffix}.example.test`,
			})),
		)
		.returning();
	projectId = projects[0].id;
	otherProjectId = projects[1].id;

	await refreshEmailDomain((await addCustomDomain(organizationId, parent)).row);
	const { row } = await addCustomDomain(
		organizationId,
		child,
		EmailDmarcPolicy.AUTO,
		true,
	);
	await setEmailDomainReceiving(await refreshEmailDomain(row), true);
	await setEmailDomainReceiving(await domainRow(parent), true);
	await db.insert(tables.emailRoute).values(
		[`*@${child}`, `support@${parent}`].map((pattern) => ({
			organizationId,
			projectId,
			pattern,
		})),
	);
});

afterAll(async () => {
	setEmailProvider(null);
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

beforeEach(async () => {
	vi.clearAllMocks();
	await db
		.delete(tables.emailMessage)
		.where(eq(tables.emailMessage.organizationId, organizationId));
});

describe("a receive-only domain", () => {
	test("is receive-only from its first insert, before the provider knows it", async () => {
		expect(atRegistration).toMatchObject({
			domain: child,
			receiveOnlyStatus: EmailDomainStatus.PENDING,
			status: EmailDomainStatus.PENDING,
		});
		const row = await domainRow();
		expect(emailDomainVerification(row)).toBe(EmailDomainStatus.VERIFIED);
		// What code that only knows `status` reads: not verified, so no sending.
		expect(row.status).toBe(EmailDomainStatus.PENDING);
	});

	test("the database refuses the sending status an older version would write", async () => {
		for (const status of [
			EmailDomainStatus.VERIFIED,
			EmailDomainStatus.FAILED,
		]) {
			await expect(
				db
					.update(tables.emailDomain)
					.set({ status })
					.where(eq(tables.emailDomain.domain, child)),
			).rejects.toMatchObject({
				cause: { constraint: "email_domain_receive_only_check" },
			});
		}
	});

	test("rechecks keep it receive-only", async () => {
		provider.getDomainIdentityStatus.mockResolvedValueOnce({
			verified: false,
			dkim: "failed",
			mailFrom: null,
			error: "DKIM missing",
		});
		expect(await refreshEmailDomain(await domainRow())).toMatchObject({
			status: EmailDomainStatus.PENDING,
			receiveOnlyStatus: EmailDomainStatus.FAILED,
		});
		expect(await refreshEmailDomain(await domainRow())).toMatchObject({
			status: EmailDomainStatus.PENDING,
			receiveOnlyStatus: EmailDomainStatus.VERIFIED,
		});
	});

	test("an existing domain cannot be added again with another mode", async () => {
		for (const receiveOnly of [true, false]) {
			for (const domain of [child, parent]) {
				await expect(
					addCustomDomain(
						organizationId,
						domain,
						EmailDmarcPolicy.AUTO,
						receiveOnly,
					),
				).rejects.toMatchObject({ code: "domain_taken" });
			}
		}
		expect((await domainRow(parent)).receiveOnlyStatus).toBeNull();
		expect((await domainRow()).receiveOnlyStatus).not.toBeNull();
	});

	test("routes received email to the project", async () => {
		expect(await receiveRouted(alias)).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			recipient: alias,
		});
		const other = `other@${child}`;
		await db.insert(tables.emailRoute).values({
			organizationId,
			projectId: otherProjectId,
			pattern: other,
		});
		expect(await receiveRouted(other, otherProjectId)).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			recipient: other,
		});
	});

	test.each([
		["an empty allowlist", { allowedFrom: [], receive: [] }],
		[
			"a wildcard receive route",
			{ allowedFrom: [`*@${parent}`], receive: [`*@${child}`] },
		],
		["an explicit allowlist", { allowedFrom: [`*@${child}`], receive: [] }],
	])("refuses worker sends despite %s, in every project", async (_, policy) => {
		for (const sender of [projectId, otherProjectId]) {
			await expect(
				sendWorkerEmail({
					organizationId,
					projectId: sender,
					policy: { defaultFrom: null, ...policy },
					message: {
						from: `Alias <ALIAS@${child.toUpperCase()}>`,
						to: "customer@example.net",
						subject: "Hi",
						text: "Hello",
					},
				}),
			).rejects.toMatchObject(refused);
		}
		await expectNoEffects();
	});

	test.each([EmailPurpose.AUTH, EmailPurpose.WORKER])(
		"refuses %s sends, formatted and raw",
		async (purpose) => {
			const target = { organizationId, projectId, purpose, from: alias };
			await expect(
				sendEmail({
					...target,
					to: "customer@example.net",
					subject: "Hi",
					html: "",
					text: "Hello",
				}),
			).rejects.toMatchObject(refused);
			await expect(
				sendRawEmail({
					...target,
					to: ["customer@example.net"],
					subject: "Hi",
					raw,
				}),
			).rejects.toMatchObject(refused);
			await expectNoEffects();
		},
	);

	test("refuses replies and forwards, without storing a relay", async () => {
		const inbound = await receiveRouted(alias);
		const forward = { rcptTo: "team@example.net", raw, headers: undefined };
		const insert = vi.spyOn(db, "insert");
		try {
			for (const send of [
				() => replyToInboundEmail(inbound, { text: "Hello" }),
				() => forwardInboundEmail(inbound, forward),
				() => forwardInboundEmail(inbound, { ...forward, relayReplies: true }),
				() =>
					createReplyRelay({
						organizationId,
						projectId,
						receivedAt: alias,
						replier: "team@example.net",
						recipient: {
							name: null,
							address: "sender@example.net",
							localPart: "sender",
							domain: "example.net",
						},
						inReplyTo: null,
						references: [],
					}),
			]) {
				await expect(send()).rejects.toMatchObject(refused);
			}
			expect(insert).not.toHaveBeenCalled();
		} finally {
			insert.mockRestore();
		}
		await expectNoEffects();
	});

	test("refuses relays left from before the domain was receive-only", async () => {
		const address = `alias+ploy-${randomBytes(10).toString("hex")}@${child}`;
		const [relay] = await db
			.insert(tables.emailReplyRelay)
			.values({
				organizationId,
				projectId,
				address,
				sender: alias,
				replier: "team@example.net",
				recipient: "sender@example.net",
				references: "",
			})
			.returning();
		await expect(
			relayReply({ organizationId, recipient: address }, raw),
		).rejects.toMatchObject(refused);
		expect(
			await db.query.emailReplyRelay.findFirst({ where: { id: relay.id } }),
		).toEqual(relay);
		await expectNoEffects();
	});

	test.each([
		["from", { receive: `compose@${parent}`, from: alias }],
		["receive", { receive: alias, from: `support@${parent}` }],
	])("refuses compose.%s before claiming the message", async (_, addresses) => {
		const routes = Object.values(addresses).map((pattern) => ({
			organizationId,
			projectId,
			pattern,
		}));
		await db.insert(tables.emailRoute).values(routes).onConflictDoNothing();
		const compose = { ...addresses, senders: ["owner@example.net"] };
		await db
			.insert(tables.projectEmailBinding)
			.values({ projectId, compose })
			.onConflictDoUpdate({
				target: tables.projectEmailBinding.projectId,
				set: { compose },
			});
		const inbound = await receiveRouted(compose.receive);
		expect(await composeInboundEmail(inbound, raw)).toEqual({
			dropped: `${child} only receives email: compose cannot use it.`,
		});
		await expectNoEffects();
	});

	test("keeps Ploy's own notice about an unknown mailbox", async () => {
		const other = `unrouted.${parent}`;
		const { row } = await addCustomDomain(
			organizationId,
			other,
			EmailDmarcPolicy.AUTO,
			true,
		);
		await setEmailDomainReceiving(await refreshEmailDomain(row), true);
		const inbound = await receive(`nobody@${other}`);
		expect(inbound.projectId).toBeNull();
		expect(
			await db.query.emailDeliveryNotification.findMany({
				where: { inboundId: inbound.id },
			}),
		).toMatchObject([{ kind: "sender_failure", reason: "mailbox_missing" }]);
	});
});

describe("concurrent registrations of one domain", () => {
	test.each([
		["ordinary", "receive-only", false],
		["receive-only", "ordinary", true],
	])(
		"an uncommitted %s one makes the %s one fail as taken",
		async (_winner, _loser, winnerReceiveOnly) => {
			const domain = `race-${String(winnerReceiveOnly)}.${parent}`;
			let loser: Promise<unknown> | undefined;
			await db.transaction(async (tx) => {
				await tx.insert(tables.emailDomain).values({
					organizationId,
					domain,
					kind: EmailDomainKind.CUSTOM,
					receiveOnlyStatus: winnerReceiveOnly
						? EmailDomainStatus.PENDING
						: null,
				});
				const { rows } = await tx.execute<{ pid: number }>(
					sql`SELECT pg_backend_pid() AS pid`,
				);
				loser = addCustomDomain(
					organizationId,
					domain,
					EmailDmarcPolicy.AUTO,
					!winnerReceiveOnly,
				).catch((error: unknown) => error);
				// The loser saw no row yet and now waits for this transaction.
				await vi.waitFor(async () => {
					const waiting = await db.execute(
						sql`SELECT 1 FROM pg_stat_activity WHERE ${rows[0].pid}::int = ANY(pg_blocking_pids(pid))`,
					);
					expect(waiting.rows).toHaveLength(1);
				});
			});

			expect(await loser).toMatchObject({
				name: "EmailError",
				code: "domain_taken",
				status: 409,
			});
			expect(provider.createDomainIdentity).not.toHaveBeenCalled();
			expect(provider.deleteDomainIdentity).not.toHaveBeenCalled();
			expect((await domainRow(domain)).receiveOnlyStatus).toBe(
				winnerReceiveOnly ? EmailDomainStatus.PENDING : null,
			);
		},
	);

	test("another constraint's failure is not reported as taken", async () => {
		await expect(
			addCustomDomain(`missing-${suffix}`, `orphan.${parent}`),
		).rejects.toMatchObject({ cause: { code: "23503" } });
		expect(provider.createDomainIdentity).not.toHaveBeenCalled();
	});
});

describe("other domains of the organization", () => {
	test("the verified parent still sends, replies and relays", async () => {
		const row = await domainRow(parent);
		expect(row).toMatchObject({
			kind: EmailDomainKind.CUSTOM,
			status: EmailDomainStatus.VERIFIED,
			receiveOnlyStatus: null,
		});
		await sendWorkerEmail({
			organizationId,
			projectId,
			policy: { defaultFrom: null, allowedFrom: [], receive: [] },
			message: {
				from: `hello@${parent}`,
				to: "customer@example.net",
				subject: "Hi",
				text: "Hello",
			},
		});
		const inbound = await receiveRouted(`support@${parent}`);
		await replyToInboundEmail(inbound, { text: "Hello" });
		await forwardInboundEmail(inbound, {
			rcptTo: "team@example.net",
			raw,
			headers: undefined,
			relayReplies: true,
		});
		expect(provider.send).toHaveBeenCalledTimes(2);
		expect(provider.sendRaw).toHaveBeenCalledTimes(1);
		expect(
			await db.query.emailReplyRelay.findMany({
				where: { projectId, sender: { like: `%@${parent}` } },
			}),
		).toHaveLength(1);
	});

	test("an unverified or unknown sender keeps its error", async () => {
		const pending = await addCustomDomain(organizationId, `new.${parent}`);
		for (const domain of [pending.row.domain, `unknown.${parent}`]) {
			await expect(
				sendEmail({
					organizationId,
					projectId,
					purpose: EmailPurpose.WORKER,
					from: `hello@${domain}`,
					to: "customer@example.net",
					subject: "Hi",
					html: "",
					text: "Hello",
				}),
			).rejects.toMatchObject({ code: "domain_not_verified" });
		}
		await expectNoEffects();
	});
});

describe("the registration gate", () => {
	afterEach(() => {
		vi.stubEnv(GATE, organizationId);
	});

	test.each([
		["unset", () => undefined],
		["empty", () => ""],
		["blank entries", () => " , ,"],
		["false", () => "false"],
		["off", () => "off"],
		["true", () => "true"],
		["1", () => "1"],
		["a wildcard", () => "*"],
		["another organization", () => `other-${suffix}`],
		["a longer id", () => `${organizationId}x`],
		["a shorter id", () => organizationId.slice(0, -1)],
		["another separator", () => `${organizationId};other-${suffix}`],
	])("stays closed when it is %s", async (_, value) => {
		vi.stubEnv(GATE, value());
		const domain = `gated.${parent}`;
		await expect(
			addCustomDomain(organizationId, domain, EmailDmarcPolicy.AUTO, true),
		).rejects.toMatchObject({
			code: "access_not_approved",
			status: 403,
			message: "Receive-only domains are not available for this organization.",
		});
		expect(
			await db.query.emailDomain.findFirst({ where: { domain } }),
		).toBeUndefined();
		expect(provider.ensureTenant).not.toHaveBeenCalled();
		expect(provider.createDomainIdentity).not.toHaveBeenCalled();
	});

	test("opens for an organization in the list", async () => {
		vi.stubEnv(GATE, ` other-${suffix} , ${organizationId} `);
		const { row } = await addCustomDomain(
			organizationId,
			`listed.${parent}`,
			EmailDmarcPolicy.AUTO,
			true,
		);
		expect(row).toMatchObject({
			status: EmailDomainStatus.PENDING,
			receiveOnlyStatus: EmailDomainStatus.PENDING,
		});
	});

	test("does not affect ordinary domains", async () => {
		vi.stubEnv(GATE, undefined);
		const { row } = await addCustomDomain(organizationId, `ordinary.${parent}`);
		expect(row.receiveOnlyStatus).toBeNull();
		expect(await refreshEmailDomain(row)).toMatchObject({
			status: EmailDomainStatus.VERIFIED,
			receiveOnlyStatus: null,
		});
	});

	test("once closed again, leaves existing domains receiving and unable to send", async () => {
		vi.stubEnv(GATE, undefined);
		await expect(
			sendEmail({
				organizationId,
				projectId,
				purpose: EmailPurpose.WORKER,
				from: alias,
				to: "customer@example.net",
				subject: "Hi",
				html: "",
				text: "Hello",
			}),
		).rejects.toMatchObject(refused);
		await expectNoEffects();
		expect(await refreshEmailDomain(await domainRow())).toMatchObject({
			status: EmailDomainStatus.PENDING,
			receiveOnlyStatus: EmailDomainStatus.VERIFIED,
		});
		expect(await receiveRouted(alias)).toMatchObject({
			status: EmailInboundStatus.RECEIVED,
			recipient: alias,
		});
	});
});
