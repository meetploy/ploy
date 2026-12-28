import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, expect, test, vi } from "vitest";

import {
	db,
	eq,
	tables,
	EmailAccessStatus,
	EmailDomainKind,
	EmailDomainStatus,
	EmailPurpose,
} from "@meetploy/db";
import { parseMailbox } from "@meetploy/shared";

import { sendRawEmail } from "./send.js";

const sendRaw = vi.hoisted(() => vi.fn());
vi.mock("./providers/index.js", () => ({ emailProvider: () => ({ sendRaw }) }));
const suffix = randomBytes(6).toString("hex");
const domain = "raw-name-" + suffix + ".test";
let organizationId: string;
beforeAll(async () => {
	const [org] = await db
		.insert(tables.organization)
		.values({ name: "Raw sender name " + suffix })
		.returning();
	organizationId = org.id;
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Controlled sender identity test",
		status: EmailAccessStatus.APPROVED,
	});
	await db.insert(tables.emailDomain).values({
		organizationId,
		domain,
		kind: EmailDomainKind.CUSTOM,
		status: EmailDomainStatus.VERIFIED,
	});
});
afterAll(async () => {
	if (organizationId) {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}
});

test("raw sending preserves the authorized public display name for the provider", async () => {
	sendRaw.mockResolvedValue({
		messageId: "raw-name-" + suffix,
		headerMessageId: "<raw-name-" + suffix + "@test>",
	});
	const from = `Service Support <support@${domain}>`;
	await sendRawEmail({
		organizationId,
		projectId: null,
		purpose: EmailPurpose.WORKER,
		from,
		to: ["controlled-" + suffix + "@example.net"],
		subject: "Public support identity",
		raw: Buffer.from(
			`From: ${from}\r\nTo: controlled-${suffix}@example.net\r\nSubject: Public support identity\r\n\r\nControlled body.\r\n`,
		),
	});
	expect(parseMailbox(sendRaw.mock.calls[0][0].from)).toMatchObject({
		name: "Service Support",
		address: `support@${domain}`,
	});
});
