import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { db, EmailAccessStatus, EmailPurpose, eq, tables } from "@meetploy/db";

import { provisionPlatformDomain } from "./domains.js";
import { EmailError } from "./errors.js";
import { sendEmail, sendRawEmail } from "./send.js";

const suffix = randomUUID().slice(0, 8);
let organizationId: string;
let projects: string[];
const from = `sender@quota-${suffix}.ploy.email`;
beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Quota ${suffix}` })
		.returning();
	organizationId = organization.id;
	await db.insert(tables.emailAccess).values({
		organizationId,
		useCase: "Local quota regression",
		status: EmailAccessStatus.APPROVED,
		organizationDailyLimit: 4,
	});
	await provisionPlatformDomain(organizationId, `quota-${suffix}`);
	const rows = await db
		.insert(tables.project)
		.values(
			[0, 1].map((index) => ({
				organizationId,
				name: `Quota ${index}`,
				deploymentUrl: `quota-${suffix}-${index}.localhost`,
			})),
		)
		.returning();
	projects = rows.map((row) => row.id);
});
afterAll(async () => {
	if (organizationId) {
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, organizationId));
	}
});
function send(index: number, count = 1) {
	return sendEmail({
		organizationId,
		projectId: projects[index % 2],
		purpose: index % 2 ? EmailPurpose.AUTH : EmailPurpose.WORKER,
		from,
		to: Array.from(
			{ length: count },
			(_, i) => `quota-${suffix}-${index}-${i}@example.com`,
		),
		subject: "Local quota test",
		text: "test",
		html: "",
	});
}
describe("organization email budget", () => {
	test("shares one budget across projects, auth, worker and raw mail, counting all recipients", async () => {
		await send(0, 2);
		await send(1);
		await sendRawEmail({
			organizationId,
			projectId: projects[0],
			purpose: EmailPurpose.WORKER,
			from,
			to: [`raw-${suffix}@example.com`],
			subject: "Local raw test",
			raw: new TextEncoder().encode(
				`From: ${from}\r\nTo: raw-${suffix}@example.com\r\nSubject: Local raw test\r\n\r\ntest`,
			),
		});
		await expect(send(2)).rejects.toMatchObject({
			code: "quota_exceeded",
			status: 429,
		});
		expect(
			await db.query.emailMessage.findMany({ where: { organizationId } }),
		).toHaveLength(4);
	});
	test("honors manual increases without resetting the existing counter", async () => {
		await db
			.update(tables.emailAccess)
			.set({ organizationDailyLimit: 7 })
			.where(eq(tables.emailAccess.organizationId, organizationId));
		const results = await Promise.allSettled(
			Array.from({ length: 8 }, (_, index) => send(10 + index)),
		);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(2);
		for (const result of results) {
			if (result.status === "rejected") {
				expect(result.reason).toBeInstanceOf(EmailError);
			}
		}
		expect(
			await db.query.emailMessage.findMany({ where: { organizationId } }),
		).toHaveLength(6);
	});
});
