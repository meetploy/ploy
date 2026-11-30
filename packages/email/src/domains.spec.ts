import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	DnsManagementMode,
	DnsRecordType,
	DomainVerificationStatus,
	EmailDomainKind,
	eq,
	tables,
} from "@meetploy/db";
import { queueDomainSync } from "@meetploy/dns";

import { checkEmailDnsRecords } from "./dns-check.js";
import {
	addCustomDomain,
	emailDomainDnsRecords,
	refreshEmailDomain,
	removeEmailDomain,
	restoreDefaultDmarc,
	setEmailDomainReceiving,
	storedRecordChecks,
} from "./domains.js";

import type * as Dns from "@meetploy/dns";

vi.mock("@meetploy/dns", async (importOriginal) => ({
	...(await importOriginal<typeof Dns>()),
	queueDomainSync: vi.fn(),
}));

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
	return {
		Resolver,
		default: { NODATA: "ENODATA", NOTFOUND: "ENOTFOUND", Resolver },
	};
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

	test("flags a name with more than one DMARC record", async () => {
		const dup = `dup-${suffix}.example.com`;
		dns.answers.set(`TXT _dmarc.${dup}`, [
			["v=DMARC1; p=none;"],
			["v=DMARC1; p=reject;"],
		]);
		const [dmarc] = emailDomainDnsRecords({
			domain: dup,
			kind: EmailDomainKind.CUSTOM,
			dkimTokens: [],
			mailFromDomain: null,
			receivingEnabled: false,
		});

		const [check] = await checkEmailDnsRecords(dup, [dmarc]);
		expect(check.status).toBe("mismatch");
		expect(check.hint).toMatch(/more than one DMARC record/);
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

describe("email records on Ploy DNS", () => {
	const zoneId = `emaildns-zone-${suffix}`;
	const zoneDomain = `emaildns-${suffix}.example.test`;

	beforeAll(async () => {
		await db.insert(tables.organizationDomain).values({
			id: zoneId,
			organizationId,
			domain: zoneDomain,
			verificationToken: "token",
			verificationStatus: DomainVerificationStatus.VERIFIED,
			dnsManagementMode: DnsManagementMode.PLOY_MANAGED,
			nsVerified: true,
		});
	});

	test("queues a zone sync when records are written and removed", async () => {
		const { row, managedDns } = await addCustomDomain(
			organizationId,
			`mail.${zoneDomain}`,
		);

		expect(managedDns).toBe(true);
		expect(queueDomainSync).toHaveBeenCalledWith(zoneId);
		const written = await db.query.dnsRecord.findMany({
			where: { emailDomainId: { eq: row.id } },
		});
		expect(written.length).toBeGreaterThan(0);

		vi.mocked(queueDomainSync).mockClear();
		await removeEmailDomain(row);

		expect(queueDomainSync).toHaveBeenCalledTimes(1);
		expect(queueDomainSync).toHaveBeenCalledWith(zoneId);
		const remaining = await db.query.dnsRecord.findMany({
			where: { organizationDomainId: { eq: zoneId } },
		});
		expect(remaining.filter((record) => record.emailDomainId)).toEqual([]);
	});

	test("writes DMARC and keeps it when receiving changes", async () => {
		const { row } = await addCustomDomain(
			organizationId,
			`dmarc.${zoneDomain}`,
		);
		const dmarcWhere = {
			organizationDomainId: { eq: zoneId },
			name: { eq: "_dmarc.dmarc" },
			type: DnsRecordType.TXT,
		};

		const written = await db.query.dnsRecord.findMany({ where: dmarcWhere });
		expect(written.map((record) => record.content)).toEqual([
			"v=DMARC1; p=none;",
		]);
		expect(written[0].emailDomainId).toBe(row.id);

		await setEmailDomainReceiving(row, true);
		const afterReceiving = await db.query.dnsRecord.findMany({
			where: { emailDomainId: { eq: row.id } },
		});
		expect(
			afterReceiving
				.filter((record) => record.type === DnsRecordType.TXT)
				.map((record) => record.name),
		).toContain("_dmarc.dmarc");
		expect(
			afterReceiving.some(
				(record) => record.type === DnsRecordType.MX && record.name === "dmarc",
			),
		).toBe(true);

		await removeEmailDomain(row);
		expect(await db.query.dnsRecord.findMany({ where: dmarcWhere })).toEqual(
			[],
		);
	});

	test("never replaces the customer's DMARC record", async () => {
		await db.insert(tables.dnsRecord).values({
			organizationDomainId: zoneId,
			name: "_dmarc.own",
			type: DnsRecordType.TXT,
			content: "v=DMARC1; p=reject;",
			ttl: 3600,
		});

		const { row } = await addCustomDomain(organizationId, `own.${zoneDomain}`);
		await setEmailDomainReceiving(row, true);

		const dmarc = await db.query.dnsRecord.findMany({
			where: {
				organizationDomainId: { eq: zoneId },
				name: { eq: "_dmarc.own" },
			},
		});
		expect(
			dmarc.map(({ content, emailDomainId }) => ({ content, emailDomainId })),
		).toEqual([{ content: "v=DMARC1; p=reject;", emailDomainId: null }]);

		await removeEmailDomain(row);
	});

	test("drops its DMARC record once the customer has their own", async () => {
		const { row } = await addCustomDomain(organizationId, `late.${zoneDomain}`);
		await db.insert(tables.dnsRecord).values({
			organizationDomainId: zoneId,
			name: "_dmarc.late",
			type: DnsRecordType.TXT,
			content: "v=DMARC1; p=quarantine;",
			ttl: 3600,
		});

		await setEmailDomainReceiving(row, true);

		const dmarc = await db.query.dnsRecord.findMany({
			where: {
				organizationDomainId: { eq: zoneId },
				name: { eq: "_dmarc.late" },
			},
		});
		expect(
			dmarc.map(({ content, emailDomainId }) => ({ content, emailDomainId })),
		).toEqual([{ content: "v=DMARC1; p=quarantine;", emailDomainId: null }]);

		await removeEmailDomain(row);
	});

	test("keeps a DMARC record the customer took over and restores the default after it is deleted", async () => {
		const { row } = await addCustomDomain(
			organizationId,
			`taken.${zoneDomain}`,
		);
		const dmarcWhere = {
			organizationDomainId: { eq: zoneId },
			name: { eq: "_dmarc.taken" },
		};
		const dmarc = async () =>
			(await db.query.dnsRecord.findMany({ where: dmarcWhere })).map(
				({ content, emailDomainId }) => ({ content, emailDomainId }),
			);

		await db
			.update(tables.dnsRecord)
			.set({ content: "v=DMARC1; p=reject;", emailDomainId: null })
			.where(eq(tables.dnsRecord.name, "_dmarc.taken"));
		await setEmailDomainReceiving(row, true);
		expect(await dmarc()).toEqual([
			{ content: "v=DMARC1; p=reject;", emailDomainId: null },
		]);

		await db
			.delete(tables.dnsRecord)
			.where(eq(tables.dnsRecord.name, "_dmarc.taken"));
		vi.mocked(queueDomainSync).mockClear();
		await restoreDefaultDmarc(
			{ id: zoneId, domain: zoneDomain, organizationId },
			"_dmarc.taken",
		);
		expect(await dmarc()).toEqual([
			{ content: "v=DMARC1; p=none;", emailDomainId: row.id },
		]);
		expect(queueDomainSync).toHaveBeenCalledWith(zoneId);

		await restoreDefaultDmarc(
			{ id: zoneId, domain: zoneDomain, organizationId },
			"_dmarc.unknown",
		);
		await removeEmailDomain(row);
	});
});
