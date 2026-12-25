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
	EmailMessageStatus,
	EmailPurpose,
	EmailSuppressionReason,
	eq,
	inArray,
	like,
	sql,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { provisionPlatformDomain } from "./domains.js";
import { EmailError } from "./errors.js";
import { handleSesEvent } from "./events.js";
import { setEmailProvider } from "./providers/index.js";
import { createLogProvider } from "./providers/local.js";
import { getEmailReputation, listBlockedAddresses } from "./reputation.js";
import { sendEmail } from "./send.js";
import {
	findBlocksAsAdmin,
	liftBlockAsAdmin,
	liftOwnBlock,
	listSuppressionLifts,
} from "./suppression-lifts.js";

import type { ProviderSuppression } from "./providers/types.js";

const suffix = randomBytes(5).toString("hex");
const { BOUNCE, COMPLAINT, MANUAL } = EmailSuppressionReason;

let orgA: string;
let orgB: string;
let projectId: string;
let userId: string;
let sequence = 0;

/** What the fake SES account-level list holds, and what was asked of it. */
const sesList = new Map<string, ProviderSuppression>();
const removeSuppression = vi.fn(async (email: string) => {
	sesList.delete(email);
});
const getSuppression = vi.fn(async (email: string) => {
	return sesList.get(email) ?? null;
});

const actor = () => ({ userId, viaToken: false });
const label = (org: string) => `${org === orgA ? "a" : "b"}-${suffix}`;
const address = (name: string) => `${name}-${++sequence}-${suffix}@example.net`;

async function send(org: string, to: string | string[], project?: string) {
	return await sendEmail({
		organizationId: org,
		projectId: project ?? null,
		purpose: EmailPurpose.WORKER,
		from: `noreply@lift-${label(org)}.ploy.email`,
		to,
		subject: "Hello",
		html: "",
		text: "Hi",
	});
}

/** SES lists the address and publishes the bounce of the message. */
async function bounce(
	messageId: string,
	recipients: string | [string, string][],
	bounceSubType = "General",
) {
	const list: [string, string][] =
		typeof recipients === "string"
			? [[recipients, "550 5.1.1 user unknown"]]
			: recipients;
	for (const [email] of list) {
		if (bounceSubType === "General") {
			sesList.set(email.toLowerCase(), { reason: "bounce", messageId });
		}
	}
	await handleSesEvent({
		eventType: "Bounce",
		mail: { messageId },
		bounce: {
			bounceType: "Permanent",
			bounceSubType,
			bouncedRecipients: list.map(([emailAddress, diagnosticCode]) => ({
				emailAddress,
				diagnosticCode,
			})),
		},
	});
}

async function complain(messageId: string, email: string) {
	sesList.set(email, { reason: "complaint", messageId });
	await handleSesEvent({
		eventType: "Complaint",
		mail: { messageId },
		complaint: {
			complainedRecipients: [{ emailAddress: email }],
			complaintFeedbackType: "abuse",
		},
	});
}

async function sendAndBounce(org: string, to: string, project?: string) {
	const sent = await send(org, to, project);
	await bounce(sent.providerMessageId, to);
	return sent;
}

function rows(email: string) {
	return db.query.emailSuppression.findMany({ where: { email } });
}

function lifts(email: string) {
	return db.query.emailSuppressionLift.findMany({
		where: { email },
		orderBy: { createdAt: "asc" },
	});
}

/** Moves everything known about an address into the past. */
async function age(email: string, days: number) {
	const interval = sql`make_interval(days => ${days})`;
	await db
		.update(tables.emailSuppression)
		.set({ createdAt: sql`created_at - ${interval}` })
		.where(eq(tables.emailSuppression.email, email));
	await db
		.update(tables.emailSuppressionLift)
		.set({ createdAt: sql`created_at - ${interval}` })
		.where(eq(tables.emailSuppressionLift.email, email));
	await db
		.update(tables.emailMessage)
		.set({ createdAt: sql`created_at - ${interval}` })
		.where(eq(tables.emailMessage.toAddress, email));
}

async function refusal(promise: Promise<unknown>): Promise<EmailError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof EmailError) {
			return error;
		}
		throw error;
	}
	throw new Error("expected a refusal");
}

const lift = (org: string, email: string) => liftOwnBlock(org, email, actor());

beforeAll(async () => {
	setEmailProvider(createLogProvider());
	const organizations = await db
		.insert(tables.organization)
		.values([{ name: `Lift A ${suffix}` }, { name: `Lift B ${suffix}` }])
		.returning();
	[orgA, orgB] = organizations.map((org) => org.id);
	const [project] = await db
		.insert(tables.project)
		.values({
			organizationId: orgA,
			name: `lift-${suffix}`,
			deploymentUrl: `lift-${suffix}.example.test`,
		})
		.returning();
	projectId = project.id;
	const [user] = await db
		.insert(tables.user)
		.values({ email: `lifter-${suffix}@example.com` })
		.returning();
	userId = user.id;
	for (const org of [orgA, orgB]) {
		await db.insert(tables.emailAccess).values({
			organizationId: org,
			useCase: "Receipts",
			status: EmailAccessStatus.APPROVED,
			organizationDailyLimit: 1000,
			projectDailyLimit: 1000,
		});
		await provisionPlatformDomain(org, `lift-${label(org)}`);
	}
});

beforeEach(async () => {
	sesList.clear();
	removeSuppression.mockClear();
	getSuppression.mockClear();
	setEmailProvider({
		...createLogProvider(),
		getSuppression,
		removeSuppression,
	});
	const organizations = [orgA, orgB];
	await db
		.delete(tables.emailMessage)
		.where(inArray(tables.emailMessage.organizationId, organizations));
	await db
		.delete(tables.emailSuppressionLift)
		.where(like(tables.emailSuppressionLift.email, `%${suffix}%`));
	await db
		.update(tables.emailAccess)
		.set({ status: EmailAccessStatus.APPROVED })
		.where(inArray(tables.emailAccess.organizationId, organizations));
});

afterAll(async () => {
	setEmailProvider(null);
	await db
		.delete(tables.emailSuppression)
		.where(like(tables.emailSuppression.email, `%${suffix}%`));
	await db
		.delete(tables.emailSuppressionLift)
		.where(like(tables.emailSuppressionLift.email, `%${suffix}%`));
	await db
		.delete(tables.organization)
		.where(inArray(tables.organization.id, [orgA, orgB]));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

describe("both lists", () => {
	test("clears SES while Ploy's row still blocks, then the row; mail goes out again", async () => {
		const to = address("repaired");
		await sendAndBounce(orgA, to, projectId);
		expect((await refusal(send(orgA, to))).code).toBe("recipient_suppressed");
		removeSuppression.mockImplementationOnce(async (email) => {
			expect(await rows(to)).toHaveLength(1);
			expect(await lifts(to)).toHaveLength(0);
			sesList.delete(email);
		});

		await lift(orgA, to);

		expect(removeSuppression).toHaveBeenCalledExactlyOnceWith(to);
		expect(sesList.has(to)).toBe(false);
		expect(await rows(to)).toHaveLength(0);
		expect((await send(orgA, to)).id).toBeTruthy();
	});

	test("changes nothing when SES fails, and logs no address", async () => {
		const to = address("ses-down");
		await sendAndBounce(orgA, to);
		const log = vi.spyOn(logger, "error").mockImplementation(() => {});
		try {
			for (const call of [getSuppression, removeSuppression]) {
				call.mockRejectedValueOnce(
					Object.assign(new Error(`not authorized for ${to}`), {
						name: "AccessDeniedException",
					}),
				);
				const error = await refusal(lift(orgA, to));
				expect(error).toMatchObject({ code: "lift_failed", status: 502 });
				expect(error.message).toContain("Try again");
			}
			expect(JSON.stringify(log.mock.calls)).toContain("AccessDenied");
			expect(JSON.stringify(log.mock.calls)).not.toContain(to);
		} finally {
			log.mockRestore();
		}
		expect(await rows(to)).toHaveLength(1);
		expect(await lifts(to)).toHaveLength(0);
		expect(sesList.has(to)).toBe(true);
	});

	test("keeps the row when the database fails after SES, and a second try works", async () => {
		const to = address("db-down");
		await sendAndBounce(orgA, to);
		const name = sql.identifier(`fail_lift_${suffix}`);
		await db.execute(
			sql`create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'no audit for %', new.email; end $$`,
		);
		await db.execute(
			sql`create trigger ${name} before insert on email_suppression_lift for each row execute function ${name}()`,
		);
		const log = vi.spyOn(logger, "error").mockImplementation(() => {});
		try {
			expect(await refusal(lift(orgA, to))).toMatchObject({
				code: "lift_failed",
				status: 502,
			});
			expect(JSON.stringify(log.mock.calls)).not.toContain(to);
		} finally {
			log.mockRestore();
			await db.execute(sql`drop function ${name} cascade`);
		}
		expect(sesList.has(to)).toBe(false);
		expect(await rows(to)).toHaveLength(1);
		expect(await lifts(to)).toHaveLength(0);

		await lift(orgA, to);
		expect(await rows(to)).toHaveLength(0);
		expect(await lifts(to)).toHaveLength(1);
	});

	test("an address SES does not list is lifted too", async () => {
		const to = address("not-listed");
		await sendAndBounce(orgA, to);
		sesList.clear();
		await lift(orgA, to);
		expect(await rows(to)).toHaveLength(0);
	});

	test("two lifts at the same moment leave one audit entry", async () => {
		const to = address("twice");
		await sendAndBounce(orgA, to);
		const results = await Promise.allSettled([lift(orgA, to), lift(orgA, to)]);
		expect(results.map((result) => result.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(
			results.find((result) => result.status === "rejected"),
		).toMatchObject({ reason: { code: "not_blocked" } });
		expect(await lifts(to)).toHaveLength(1);
	});

	test("does not delete a block that was written while SES was asked", async () => {
		const to = address("replaced");
		await sendAndBounce(orgA, to);
		removeSuppression.mockImplementationOnce(async () => {
			await lift(orgA, to);
			// Could be lifted at once, but SES was asked before it existed.
			const refused = await send(orgA, to);
			await bounce(refused.providerMessageId, to, "OnAccountSuppressionList");
		});
		expect((await refusal(lift(orgA, to))).code).toBe("lift_failed");
		expect(await rows(to)).toHaveLength(1);
		expect(await lifts(to)).toHaveLength(1);

		await lift(orgA, to);
		expect(await rows(to)).toHaveLength(0);
	});

	test("changes no rates and does not resume paused sending", async () => {
		const to = address("paused");
		await sendAndBounce(orgA, to);
		await db
			.update(tables.emailAccess)
			.set({ status: EmailAccessStatus.SUSPENDED })
			.where(eq(tables.emailAccess.organizationId, orgA));
		const { sent, bounced } = await getEmailReputation(orgA);
		await lift(orgA, to);
		expect(await getEmailReputation(orgA)).toMatchObject({ sent, bounced });
		expect((await refusal(send(orgA, to))).code).toBe("access_not_approved");
	});
});

describe("late events", () => {
	test("a bounce of an email sent before the lift neither blocks nor counts", async () => {
		const to = address("late");
		const first = await send(orgA, to);
		const second = await send(orgB, to);
		await bounce(first.providerMessageId, to);
		await lift(orgA, to);

		await bounce(second.providerMessageId, to);
		await bounce(first.providerMessageId, to);
		expect(await rows(to)).toHaveLength(0);
		// SES listed the address again by itself.
		expect(sesList.has(to)).toBe(false);
		const message = await db.query.emailMessage.findFirst({
			where: { id: second.id },
		});
		expect(message?.status).toBe(EmailMessageStatus.BOUNCED);

		await sendAndBounce(orgA, to);
		const { addresses } = await listBlockedAddresses(orgA, { email: to });
		expect(addresses).toMatchObject([
			{ bounces: 2, lift: { status: "waiting" } },
		]);
	});

	test("an entry SES holds for another email stays, also when SES fails", async () => {
		const to = address("late-other");
		const first = await send(orgA, to);
		await bounce(first.providerMessageId, to);
		await lift(orgA, to);
		removeSuppression.mockClear();
		getSuppression.mockResolvedValueOnce({
			reason: "complaint",
			messageId: "another-message",
		});
		await bounce(first.providerMessageId, to);
		expect(removeSuppression).not.toHaveBeenCalled();

		getSuppression.mockRejectedValueOnce(new Error("timeout"));
		await bounce(first.providerMessageId, to);
		expect(await rows(to)).toHaveLength(0);
	});

	test("a refusal from SES's own list blocks but is not another bounce", async () => {
		const to = address("ses-refused");
		await sendAndBounce(orgA, to);
		await lift(orgA, to);

		const refused = await send(orgA, to);
		const real = await send(orgA, to);
		await bounce(refused.providerMessageId, to, "OnAccountSuppressionList");
		expect(
			(await listBlockedAddresses(orgA, { email: to })).addresses,
		).toMatchObject([{ bounces: 1, lift: { status: "available" } }]);

		// The mailbox bounced for real meanwhile.
		await bounce(real.providerMessageId, to);
		expect(
			(await listBlockedAddresses(orgA, { email: to })).addresses,
		).toMatchObject([
			{
				bounces: 2,
				detail: "550 5.1.1 user unknown",
				lift: { status: "waiting" },
			},
		]);
	});

	test("a complaint is not late because a bounce was lifted", async () => {
		const to = address("late-complaint");
		const first = await send(orgA, to);
		const second = await send(orgA, to);
		await bounce(first.providerMessageId, to);
		await lift(orgA, to);
		await complain(second.providerMessageId, to);
		expect(await rows(to)).toMatchObject([
			{ reason: COMPLAINT, organizationId: orgA },
		]);
	});

	test("a complaint about an email sent before its lift does not block again", async () => {
		const to = address("complaint-again");
		const first = await send(orgA, to);
		const second = await send(orgA, to);
		await complain(first.providerMessageId, to);
		await liftBlockAsAdmin(to, orgA, actor());
		await complain(second.providerMessageId, to);
		expect(await rows(to)).toHaveLength(0);
		expect(sesList.has(to)).toBe(false);
	});

	test("a late bounce at the same moment as the lift never blocks", async () => {
		for (let round = 0; round < 5; round++) {
			const to = address("race");
			const first = await send(orgA, to);
			const second = await send(orgA, to);
			await bounce(first.providerMessageId, to);
			await Promise.all([lift(orgA, to), bounce(second.providerMessageId, to)]);
			expect(await rows(to)).toHaveLength(0);
		}
	});

	test("each recipient of one bounce keeps its own text", async () => {
		const [one, two] = [address("one"), address("two")];
		const sent = await send(orgA, [one, two]);
		await bounce(sent.providerMessageId, [
			[one, "550 5.1.1 no such user"],
			[two.toUpperCase(), "552 5.2.2 mailbox disabled"],
		]);
		expect(await rows(one)).toMatchObject([
			{ detail: "550 5.1.1 no such user" },
		]);
		expect(await rows(two)).toMatchObject([
			{ detail: "552 5.2.2 mailbox disabled" },
		]);
		const messages = await db.query.emailMessage.findMany({
			where: { providerMessageId: sent.providerMessageId },
		});
		expect(
			Object.fromEntries(messages.map((row) => [row.toAddress, row.error])),
		).toEqual({
			[one]: "550 5.1.1 no such user",
			[two]: "552 5.2.2 mailbox disabled",
		});
	});
});

describe("repeated bounces", () => {
	test("wait 7 days, then 30, then need an admin", async () => {
		const to = address("again");
		await sendAndBounce(orgA, to);
		await lift(orgA, to);

		for (const days of [7, 30]) {
			await sendAndBounce(orgA, to);
			const [row] = await rows(to);
			const error = await refusal(lift(orgA, to));
			const from = new Date(row.createdAt.getTime() + days * 86_400_000);
			expect(error).toMatchObject({ code: "lift_not_yet", availableAt: from });
			expect(error.message).toContain(
				`${from.toISOString().slice(0, 10)} ${from.toISOString().slice(11, 16)} UTC`,
			);
			expect(sesList.has(to)).toBe(true);
			await age(to, days - 1);
			expect((await refusal(lift(orgA, to))).code).toBe("lift_not_yet");
			await age(to, 1);
			await lift(orgA, to);
		}

		await sendAndBounce(orgA, to);
		await age(to, 365);
		expect((await refusal(lift(orgA, to))).code).toBe("lift_not_allowed");
		await liftBlockAsAdmin(to, null, actor());
		expect(await rows(to)).toHaveLength(0);

		// An admin's lift does not reset the count.
		await sendAndBounce(orgA, to);
		expect((await refusal(lift(orgA, to))).code).toBe("lift_not_allowed");
	});

	test("two organizations taking turns are counted together and see only their own", async () => {
		const to = address("turns");
		await sendAndBounce(orgA, to);
		expect((await refusal(lift(orgB, to))).code).toBe("not_blocked");
		await lift(orgA, to);

		await sendAndBounce(orgB, to);
		const error = await refusal(lift(orgB, to));
		expect(error.code).toBe("lift_not_yet");
		expect(error.message).not.toMatch(/organi[sz]ation|sender/i);
		// Another sender's bounce: the earlier one of its own does not count.
		expect((await refusal(lift(orgA, to))).code).toBe("not_blocked");
		expect((await listBlockedAddresses(orgA, { email: to })).total).toBe(0);
		await age(to, 7);
		await lift(orgB, to);

		await sendAndBounce(orgA, to);
		expect(
			(await listBlockedAddresses(orgA, { email: to })).addresses,
		).toMatchObject([{ bounces: 3, lift: { status: "waiting" } }]);
	});

	test("the count survives a deleted organization and user", async () => {
		const to = address("orphan");
		const [org] = await db
			.insert(tables.organization)
			.values({ name: `Lift gone ${suffix}` })
			.returning();
		const [user] = await db
			.insert(tables.user)
			.values({ email: `gone-${suffix}@example.com` })
			.returning();
		await db.insert(tables.emailMessage).values({
			organizationId: org.id,
			purpose: EmailPurpose.WORKER,
			fromAddress: "noreply@example.com",
			toAddress: to,
			subject: "Hi",
			status: EmailMessageStatus.BOUNCED,
		});
		await db
			.insert(tables.emailSuppression)
			.values({ email: to, reason: BOUNCE });
		await liftOwnBlock(org.id, to, { userId: user.id, viaToken: false });
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, org.id));
		await db.delete(tables.user).where(eq(tables.user.id, user.id));
		expect(await lifts(to)).toMatchObject([
			{ organizationId: null, userId: null, bounces: 1 },
		]);

		await sendAndBounce(orgA, to);
		expect((await refusal(lift(orgA, to))).code).toBe("lift_not_yet");
	});
});

describe("what an organization cannot lift", () => {
	test("an unknown address and another sender's bounce get the same answer, without asking SES", async () => {
		const to = address("foreign");
		await sendAndBounce(orgB, to);
		const foreign = await refusal(lift(orgA, to));
		const unknown = await refusal(lift(orgA, address("unknown")));
		for (const error of [foreign, unknown]) {
			expect(error).toMatchObject({
				code: "not_blocked",
				status: 404,
				message: "This address is not blocked.",
				availableAt: undefined,
			});
		}
		expect(getSuppression).not.toHaveBeenCalled();
		expect(await rows(to)).toHaveLength(1);
	});

	test("complaints and manual blocks, also next to an own bounce", async () => {
		for (const reason of [COMPLAINT, MANUAL]) {
			const to = address(reason);
			await db
				.insert(tables.emailSuppression)
				.values({ email: to, organizationId: orgA, reason });
			expect((await refusal(lift(orgA, to))).code).toBe("lift_not_allowed");
			expect((await refusal(lift(orgB, to))).code).toBe("not_blocked");

			await db.insert(tables.emailMessage).values({
				organizationId: orgA,
				purpose: EmailPurpose.WORKER,
				fromAddress: "noreply@example.com",
				toAddress: to,
				subject: "Hi",
				status: EmailMessageStatus.BOUNCED,
			});
			await db
				.insert(tables.emailSuppression)
				.values({ email: to, reason: BOUNCE });
			expect((await refusal(lift(orgA, to))).code).toBe("lift_not_allowed");
			const { addresses } = await listBlockedAddresses(orgA, { email: to });
			expect(addresses.map((row) => row.lift.status)).toEqual([
				"support",
				"support",
			]);
			expect(await rows(to)).toHaveLength(2);
		}
		expect(removeSuppression).not.toHaveBeenCalled();
	});

	test("a bounce SES lists because of a complaint", async () => {
		const to = address("ses-complaint");
		await sendAndBounce(orgA, to);
		sesList.set(to, { reason: "complaint", messageId: "another-message" });
		expect((await refusal(lift(orgA, to))).code).toBe("lift_not_allowed");
		expect(removeSuppression).not.toHaveBeenCalled();
		expect(await rows(to)).toHaveLength(1);
	});
});

test("at most 20 lifts per organization and day, also in parallel", async () => {
	const earlier = Array.from({ length: 18 }, () => ({
		email: address("earlier"),
		organizationId: orgA,
		admin: false,
		viaToken: false,
		reason: BOUNCE,
		blockedAt: new Date(),
		bounces: 1,
	}));
	await db.insert(tables.emailSuppressionLift).values([
		...earlier,
		// Neither yesterday's nor an admin's lifts use up the budget.
		{ ...earlier[0], createdAt: new Date(Date.now() - 86_400_000) },
		{ ...earlier[0], admin: true },
	]);
	const targets = Array.from({ length: 6 }, () => address("limit"));
	for (const to of targets) {
		await sendAndBounce(orgA, to);
	}
	const results = await Promise.allSettled(targets.map((to) => lift(orgA, to)));
	const refused = results.flatMap((result) =>
		result.status === "rejected" ? [result.reason as EmailError] : [],
	);
	expect(refused).toHaveLength(4);
	const tomorrow = new Date();
	tomorrow.setUTCHours(24, 0, 0, 0);
	for (const error of refused) {
		expect(error).toMatchObject({
			code: "lift_limit_reached",
			status: 429,
			availableAt: tomorrow,
		});
	}
	const left = await db.query.emailSuppression.findMany({
		where: { email: { in: targets } },
	});
	expect(left).toHaveLength(4);

	const other = address("limit-other");
	await sendAndBounce(orgB, other);
	await lift(orgB, other);
});

test("the list filters by project; messages without one stay organization-wide", async () => {
	const inProject = address("in-project");
	const without = address("no-project");
	const manual = address("manual");
	await sendAndBounce(orgA, inProject, projectId);
	await sendAndBounce(orgA, without);
	await db
		.insert(tables.emailSuppression)
		.values({ email: manual, organizationId: orgA, reason: MANUAL });

	const all = await listBlockedAddresses(orgA);
	expect(all.addresses.map((row) => row.email)).toEqual(
		expect.arrayContaining([inProject, without, manual]),
	);
	expect(await listBlockedAddresses(orgA, { projectId })).toMatchObject({
		total: 1,
		addresses: [{ email: inProject, lift: { status: "available" } }],
	});
	expect(await listBlockedAddresses(orgB, { projectId })).toEqual({
		total: 0,
		addresses: [],
	});
});

test("upper and lower case mean the same address", async () => {
	const to = address("Mixed.Case");
	await sendAndBounce(orgA, to);
	const result = await lift(orgA, `  ${to.toUpperCase()} `);
	expect(result.email).toBe(to.toLowerCase());
	expect(removeSuppression).toHaveBeenCalledWith(to.toLowerCase());
	expect(await rows(to.toLowerCase())).toHaveLength(0);
});

test("the audit entry keeps the lifted block, also after a new one is written", async () => {
	const to = address("audit");
	await sendAndBounce(orgA, to, projectId);
	const [blocked] = await rows(to);
	const log = vi.spyOn(logger, "info").mockImplementation(() => {});
	try {
		await liftOwnBlock(orgA, to, { userId, viaToken: true });
		const line = log.mock.calls.find(([text]) => /Lifted/.test(String(text)));
		expect(line?.[1]).toMatchObject({ organizationId: orgA, viaToken: true });
		expect(JSON.stringify(line)).not.toContain(to);
	} finally {
		log.mockRestore();
	}
	await sendAndBounce(orgA, to);
	expect(await rows(to)).toHaveLength(1);
	expect(await listSuppressionLifts(orgA, { projectId })).toMatchObject({
		total: 1,
		lifts: [
			{
				email: to,
				organizationId: orgA,
				projectId,
				userId,
				admin: false,
				viaToken: true,
				reason: BOUNCE,
				detail: "550 5.1.1 user unknown",
				blockedAt: blocked.createdAt,
				bounces: 1,
			},
		],
	});
	expect((await listSuppressionLifts(orgB)).total).toBe(0);
});

test("an admin lifts one block of any address and sees them all", async () => {
	const to = address("admin");
	await sendAndBounce(orgB, to);
	await db
		.insert(tables.emailSuppression)
		.values({ email: to, organizationId: orgA, reason: COMPLAINT });
	sesList.set(to, { reason: "complaint", messageId: "another-message" });

	expect((await findBlocksAsAdmin(to.toUpperCase())).blocks).toHaveLength(2);
	expect(await liftBlockAsAdmin(to, orgA, actor())).toMatchObject({
		admin: true,
		organizationId: orgA,
		reason: COMPLAINT,
		bounces: 0,
	});
	expect(sesList.has(to)).toBe(false);
	expect(await rows(to)).toMatchObject([{ organizationId: null }]);
	await liftBlockAsAdmin(to, null, actor());
	expect(await findBlocksAsAdmin(to)).toMatchObject({
		blocks: [],
		lifts: [{ organizationId: null, bounces: 1 }, { organizationId: orgA }],
	});
	expect((await refusal(liftBlockAsAdmin(to, null, actor()))).code).toBe(
		"not_blocked",
	);
});
