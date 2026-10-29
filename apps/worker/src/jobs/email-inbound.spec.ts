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

import { db, EmailInboundStatus, eq, tables } from "@meetploy/db";

import {
	EMAIL_RETRY_DELAYS_MS,
	processEmailInboundJob,
} from "./email-inbound.js";

const { getInboundEmail, handlerInternalFetch, TooLarge } = vi.hoisted(() => {
	class TooLarge extends Error {}
	return {
		getInboundEmail: vi.fn(),
		handlerInternalFetch: vi.fn(),
		TooLarge,
	};
});

vi.mock("@meetploy/email", () => ({
	getInboundEmail,
	InboundEmailTooLargeError: TooLarge,
}));

vi.mock("@meetploy/tools", () => ({ handlerInternalFetch }));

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
			recipient: "support@acme.ploy.email",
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
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

beforeEach(async () => {
	vi.clearAllMocks();
	await db
		.delete(tables.emailInbound)
		.where(eq(tables.emailInbound.organizationId, organizationId));
	getInboundEmail.mockResolvedValue(
		new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
	);
});

describe("email-inbound job", () => {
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
			"X-Ploy-Email-To": "support@acme.ploy.email",
		});
		expect(await reload(row.id)).toMatchObject({
			status: EmailInboundStatus.DELIVERED,
			attempts: 1,
			nextAttemptAt: null,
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
		});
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
	});

	test("leaves messages that are not due alone", async () => {
		const row = await seed({ nextAttemptAt: new Date(Date.now() + 60_000) });

		await processEmailInboundJob();

		expect(handlerInternalFetch).not.toHaveBeenCalled();
		expect((await reload(row.id))?.attempts).toBe(0);
	});
});
