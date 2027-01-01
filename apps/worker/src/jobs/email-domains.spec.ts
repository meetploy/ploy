import { afterAll, beforeAll, expect, test, vi } from "vitest";

import {
	closeDatabase,
	db,
	EmailDomainKind,
	EmailDomainStatus,
	tables,
} from "@meetploy/db";

import { processEmailDomainsJob } from "./email-domains.js";

import type { EmailDomainRow } from "@meetploy/email";

// The job works on every domain it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});
const refreshEmailDomain = vi.hoisted(() => vi.fn());
vi.mock("@meetploy/email", () => ({
	refreshEmailDomain: refreshEmailDomain.mockImplementation(
		(row: EmailDomainRow) => Promise.resolve(row),
	),
	republishPlatformDomain: vi.fn(),
	syncEmailDomainDmarc: (row: EmailDomainRow) => Promise.resolve(row),
}));

const { PENDING, VERIFIED, FAILED } = EmailDomainStatus;

beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: "Email domains job" })
		.returning();
	const fresh = new Date();
	await db.insert(tables.emailDomain).values(
		[
			{ domain: "pending", status: PENDING },
			{ domain: "stale", status: VERIFIED },
			{ domain: "fresh", status: VERIFIED, lastCheckedAt: fresh },
			{ domain: "failed", status: FAILED },
			{ domain: "only-pending", receiveOnlyStatus: PENDING },
			{ domain: "only-stale", receiveOnlyStatus: VERIFIED },
			{
				domain: "only-fresh",
				receiveOnlyStatus: VERIFIED,
				lastCheckedAt: fresh,
			},
			{ domain: "only-failed", receiveOnlyStatus: FAILED },
		].map((row) => ({
			...row,
			domain: `${row.domain}.example.test`,
			organizationId: organization.id,
			kind: EmailDomainKind.CUSTOM,
		})),
	);
});

afterAll(async () => {
	await closeDatabase();
	await database.drop();
});

test("receive-only domains are rechecked like sending domains", async () => {
	await processEmailDomainsJob();
	const checked = refreshEmailDomain.mock.calls.map(
		([row]) => (row as EmailDomainRow).domain,
	);
	expect(checked.sort()).toEqual([
		"only-pending.example.test",
		"only-stale.example.test",
		"pending.example.test",
		"stale.example.test",
	]);
});
