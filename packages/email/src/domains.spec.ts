import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, EmailDomainKind, eq, tables } from "@meetploy/db";

import {
	emailDomainDnsRecords,
	refreshEmailDomain,
	storedRecordChecks,
} from "./domains.js";

const dns = vi.hoisted(() => ({
	answers: new Map<string, string[][]>(),
}));

vi.mock("node:dns/promises", () => {
	function answer(type: string, name: string): string[][] {
		const found = dns.answers.get(`${type} ${name}`);
		if (!found) {
			throw Object.assign(new Error("queryNotFound"), { code: "ENOTFOUND" });
		}
		return found;
	}
	class Resolver {
		public setServers() {}
		public async resolveCname(name: string) {
			return answer("CNAME", name).map(([value]) => value);
		}
		public async resolveMx(name: string) {
			return answer("MX", name).map(([value]) => ({
				priority: 10,
				exchange: value,
			}));
		}
		public async resolveTxt(name: string) {
			return answer("TXT", name);
		}
	}
	return { Resolver };
});

const suffix = randomBytes(4).toString("hex");
const domain = `checks-${suffix}.example.com`;
let organizationId: string;

beforeAll(async () => {
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `Email DNS checks ${suffix}` })
		.returning();
	organizationId = organization.id;

	dns.answers.set(`CNAME tok1._domainkey.${domain}`, [
		["tok1.dkim.amazonses.com."],
	]);
	dns.answers.set(`TXT bounce.${domain}`, [["v=spf1 include:other.com -all"]]);
	dns.answers.set(`TXT _dmarc.${domain}`, [["v=DMARC1; p=reject;"]]);
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("refreshEmailDomain", () => {
	test("stores the DNS check of each custom domain record", async () => {
		const [row] = await db
			.insert(tables.emailDomain)
			.values({
				organizationId,
				domain,
				kind: EmailDomainKind.CUSTOM,
				dkimTokens: ["tok1"],
				mailFromDomain: `bounce.${domain}`,
			})
			.returning();

		await refreshEmailDomain(row);
		const stored = await db.query.emailDomain.findFirst({
			where: { id: { eq: row.id } },
		});
		if (!stored) {
			throw new Error("email domain missing");
		}

		const records = emailDomainDnsRecords(stored);
		const { checkedAt, checks } = storedRecordChecks(stored, records);
		expect(checkedAt).toBeInstanceOf(Date);
		expect(records.map((record) => record.purpose)).toEqual([
			"dkim",
			"mail_from_mx",
			"mail_from_spf",
			"dmarc",
		]);
		expect(checks).toEqual([
			{ status: "ok", found: [], hint: null },
			{ status: "missing", found: [], hint: null },
			{
				status: "mismatch",
				found: ["v=spf1 include:other.com -all"],
				hint: null,
			},
			{ status: "ok", found: [], hint: null },
		]);

		const changed = emailDomainDnsRecords({ ...stored, dkimTokens: ["tok2"] });
		expect(storedRecordChecks(stored, changed)).toEqual({
			checkedAt: null,
			checks: [undefined, undefined, undefined, undefined],
		});
	});

	test("does not check ploy.email domains", async () => {
		const [row] = await db
			.insert(tables.emailDomain)
			.values({
				organizationId,
				domain: `checks-${suffix}.ploy.email`,
				kind: EmailDomainKind.PLATFORM,
				dkimTokens: ["tok1"],
			})
			.returning();

		const refreshed = await refreshEmailDomain(row);
		expect(refreshed.recordChecks).toBeNull();
	});
});
