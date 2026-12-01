import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import {
	db,
	EmailDmarcMessageStatus,
	EmailDomainKind,
	EmailDomainStatus,
	eq,
	tables,
} from "@meetploy/db";

import {
	deleteExpiredDmarcReports,
	dmarcRecordHasRua,
	dmarcReportAddress,
	getDmarcReportOverview,
	isDmarcReportAddress,
	notifyIfReady,
	processDmarcReportEmails,
	storeDmarcReports,
} from "./dmarc-reports.js";
import { parseInboundNotification, recordInboundEmail } from "./inbound.js";

import type * as S3 from "./s3.js";

const s3 = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>() }));

vi.mock("./s3.js", async (importOriginal) => ({
	...(await importOriginal<typeof S3>()),
	getInboundEmail: vi.fn((_bucket: string, key: string) => {
		const object = s3.objects.get(key);
		return object
			? Promise.resolve(object)
			: Promise.reject(new Error("NoSuchKey"));
	}),
}));

const BUCKET = "ploy-email-inbound-test";
const suffix = randomBytes(4).toString("hex");
const domain = `dmarc-${suffix}.example.com`;
const DAY = 24 * 60 * 60;
let organizationId: string;
let row: typeof tables.emailDomain.$inferSelect;

function reportXml(options: {
	reportId: string;
	end?: number;
	domain?: string;
}) {
	const end = options.end ?? Math.floor(Date.now() / 1000) - 60;
	return `<?xml version="1.0"?>
<feedback>
	<report_metadata>
		<org_name>google.com</org_name>
		<report_id>${options.reportId}</report_id>
		<date_range><begin>${end - DAY + 1}</begin><end>${end}</end></date_range>
	</report_metadata>
	<policy_published><domain>${options.domain ?? domain}</domain><p>none</p></policy_published>
	<record>
		<row><source_ip>192.0.2.10</source_ip><count>5</count>
			<policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>fail</spf></policy_evaluated>
		</row>
		<identifiers><header_from>${options.domain ?? domain}</header_from></identifiers>
		<auth_results><dkim><domain>${domain}</domain><selector>s1</selector><result>pass</result></dkim></auth_results>
	</record>
	<record>
		<row><source_ip>192.0.2.11</source_ip><count>2</count>
			<policy_evaluated><disposition>none</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated>
		</row>
		<identifiers><header_from>other.example.org</header_from></identifiers>
		<auth_results></auth_results>
	</record>
</feedback>`;
}

function notification(
	recipient: string,
	verdicts: { spf?: string; dkim?: string; dmarc?: string } = {},
) {
	const messageId = `ses-${randomBytes(6).toString("hex")}`;
	return parseInboundNotification({
		notificationType: "Received",
		mail: {
			source: "noreply-dmarc-support@google.com",
			messageId,
			timestamp: new Date().toISOString(),
			commonHeaders: {
				from: ["noreply-dmarc-support@google.com"],
				subject: `Report domain: ${domain}`,
			},
		},
		receipt: {
			recipients: [recipient],
			spamVerdict: { status: "PASS" },
			virusVerdict: { status: "PASS" },
			spfVerdict: { status: verdicts.spf ?? "PASS" },
			dkimVerdict: { status: verdicts.dkim ?? "PASS" },
			dmarcVerdict: { status: verdicts.dmarc ?? "PASS" },
			action: {
				type: "S3",
				bucketName: BUCKET,
				objectKey: `inbound/${messageId}`,
			},
		},
	})!;
}

async function messages() {
	return await db.query.emailDmarcMessage.findMany({
		where: { emailDomainId: { eq: row.id } },
		orderBy: { createdAt: "asc" },
	});
}

beforeAll(async () => {
	vi.stubEnv("EMAIL_INBOUND_BUCKET", BUCKET);
	const [organization] = await db
		.insert(tables.organization)
		.values({ name: `DMARC test ${suffix}` })
		.returning();
	organizationId = organization.id;
	[row] = await db
		.insert(tables.emailDomain)
		.values({
			organizationId,
			domain,
			kind: EmailDomainKind.CUSTOM,
			status: EmailDomainStatus.VERIFIED,
		})
		.returning();
});

afterAll(async () => {
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe("report address", () => {
	test("is a per-domain token on the inbox domain", () => {
		expect(row.dmarcReportToken).toMatch(/^[0-9a-f]{20}$/);
		const address = dmarcReportAddress(row);
		expect(address).toBe(`dmarc-${row.dmarcReportToken}@in.ploy.email`);
		expect(isDmarcReportAddress(address)).toBe(true);
		expect(isDmarcReportAddress(address.toUpperCase())).toBe(true);
		expect(
			isDmarcReportAddress(`dmarc-${row.dmarcReportToken}@example.com`),
		).toBe(false);
		expect(isDmarcReportAddress("dmarc-nothex@in.ploy.email")).toBe(false);
	});

	test("is found in a DMARC record's rua tag", () => {
		const address = dmarcReportAddress(row);
		expect(
			dmarcRecordHasRua(
				`v=DMARC1; p=none; rua=mailto:a@b.com,mailto:${address.toUpperCase()}!10m; fo=1`,
				address,
			),
		).toBe(true);
		expect(dmarcRecordHasRua("v=DMARC1; p=reject;", address)).toBe(false);
		expect(
			dmarcRecordHasRua(`v=DMARC1; p=none; ruf=mailto:${address}`, address),
		).toBe(false);
	});
});

describe("inbound routing", () => {
	test("queues authenticated mail to a valid token, once", async () => {
		const received = notification(dmarcReportAddress(row));
		await recordInboundEmail(received);
		await recordInboundEmail(received);
		const queued = await messages();
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({
			sesMessageId: received.sesMessageId,
			status: EmailDmarcMessageStatus.RECEIVED,
			fromAddress: "noreply-dmarc-support@google.com",
		});
		const inbound = await db.query.emailInbound.findMany({
			where: { sesMessageId: { eq: received.sesMessageId } },
		});
		expect(inbound).toEqual([]);
	});

	test("drops unknown tokens, unauthenticated mail and disabled domains", async () => {
		await recordInboundEmail(
			notification(`dmarc-${"0".repeat(20)}@in.ploy.email`),
		);
		await recordInboundEmail(
			notification(dmarcReportAddress(row), { spf: "FAIL", dkim: "FAIL" }),
		);
		await recordInboundEmail(
			notification(dmarcReportAddress(row), { dmarc: "FAIL" }),
		);
		await db
			.update(tables.emailDomain)
			.set({ dmarcReportsEnabled: false })
			.where(eq(tables.emailDomain.id, row.id));
		await recordInboundEmail(notification(dmarcReportAddress(row)));
		await db
			.update(tables.emailDomain)
			.set({ dmarcReportsEnabled: true })
			.where(eq(tables.emailDomain.id, row.id));
		expect(await messages()).toHaveLength(1);
	});
});

describe("processing", () => {
	test("stores the reports of queued emails", async () => {
		const [queued] = await messages();
		s3.objects.set(
			queued.s3Key,
			Buffer.from(
				[
					"From: noreply-dmarc-support@google.com",
					"Content-Type: application/gzip",
					"Content-Transfer-Encoding: base64",
					"",
					gzipSync(reportXml({ reportId: `r1-${suffix}` })).toString("base64"),
				].join("\r\n"),
			),
		);
		await processDmarcReportEmails();
		const [processed] = await messages();
		expect(processed).toMatchObject({
			status: EmailDmarcMessageStatus.PROCESSED,
			reports: 1,
			error: null,
		});
		const reports = await db.query.emailDmarcReport.findMany({
			where: { emailDomainId: { eq: row.id } },
		});
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({
			reporterOrg: "google.com",
			reportId: `r1-${suffix}`,
			policy: "none",
			messageCount: 5,
			passCount: 5,
		});
		// The row about another domain is not kept.
		expect(reports[0].records.map((record) => record.sourceIp)).toEqual([
			"192.0.2.10",
		]);
	});

	test("fails an email without a readable report", async () => {
		const received = notification(dmarcReportAddress(row));
		await recordInboundEmail(received);
		s3.objects.set(received.objectKey, Buffer.from("Subject: hi\r\n\r\nhello"));
		await processDmarcReportEmails();
		const failed = await db.query.emailDmarcMessage.findFirst({
			where: { sesMessageId: { eq: received.sesMessageId } },
		});
		expect(failed).toMatchObject({
			status: EmailDmarcMessageStatus.FAILED,
			error: "The email has no aggregate report attached.",
		});
		const overview = await getDmarcReportOverview(row, 30);
		expect(overview.lastFailure?.error).toBe(
			"The email has no aggregate report attached.",
		);
	});

	test("deduplicates per reporter and report ID, and checks the domain", async () => {
		const xml = reportXml({ reportId: `r1-${suffix}` });
		expect(await storeDmarcReports(row, [xml], { reverseDns: false })).toEqual({
			stored: 0,
			duplicates: 1,
			errors: [],
		});
		const result = await storeDmarcReports(
			row,
			[
				reportXml({
					reportId: `r2-${suffix}`,
					domain: "unrelated.example.net",
				}),
				reportXml({
					reportId: `r3-${suffix}`,
					end: Math.floor(Date.now() / 1000) - 120 * DAY,
				}),
				"<feedback>",
			],
			{ reverseDns: false },
		);
		expect(result.stored).toBe(0);
		expect(result.errors).toEqual([
			expect.stringMatching(/is about unrelated.example.net/),
			expect.stringMatching(/outside the retention window/),
			expect.stringMatching(/^A report (is not well-formed|has no)/),
		]);
	});

	test("summarizes the stored reports", async () => {
		const overview = await getDmarcReportOverview(row, 30);
		expect(overview).toMatchObject({
			enabled: true,
			address: dmarcReportAddress(row),
			ruaTag: `rua=mailto:${dmarcReportAddress(row)}`,
			authorizationName: `${domain}._report._dmarc.in.ploy.email`,
		});
		expect(overview.summary).toMatchObject({
			reports: 1,
			messages: 5,
			passing: 5,
		});
		expect(overview.recentReports).toHaveLength(1);
	});
});

describe("ready notification", () => {
	test("tells the owners once when every sender passes", async () => {
		expect(await notifyIfReady(row.id)).toBe(false);
		const end = Math.floor(Date.now() / 1000) - 60;
		const documents = Array.from({ length: 10 }, (_, day) =>
			reportXml({ reportId: `ready-${day}-${suffix}`, end: end - day * DAY }),
		);
		const stored = await storeDmarcReports(row, documents, {
			reverseDns: false,
		});
		expect(stored.stored).toBe(10);
		expect(await notifyIfReady(row.id)).toBe(true);
		const updated = await db.query.emailDomain.findFirst({
			where: { id: { eq: row.id } },
		});
		expect(updated?.dmarcReadyNotifiedAt).toBeInstanceOf(Date);
		expect(await notifyIfReady(row.id)).toBe(false);
	});
});

describe("retention", () => {
	test("deletes reports older than 90 days", async () => {
		const now = new Date(Date.now() + 91 * DAY * 1000);
		await deleteExpiredDmarcReports(now);
		expect(
			await db.query.emailDmarcReport.findMany({
				where: { emailDomainId: { eq: row.id } },
			}),
		).toEqual([]);
		expect(await messages()).toEqual([]);
	});
});
