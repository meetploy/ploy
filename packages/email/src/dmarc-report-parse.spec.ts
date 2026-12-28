import { crc32, deflateRawSync, gzipSync } from "node:zlib";

import { describe, expect, test } from "vitest";

import {
	DmarcReportError,
	extractDmarcReportXml,
	MAX_DMARC_REPORT_RECORDS,
	parseDmarcReportXml,
} from "./dmarc-report-parse.js";

interface RecordFixture {
	ip?: string;
	count?: number | string;
	dkim?: string;
	spf?: string;
	headerFrom?: string;
	auth?: string;
	extra?: string;
}

function recordXml(record: RecordFixture = {}): string {
	return `<record>
		<row>
			<source_ip>${record.ip ?? "209.85.220.41"}</source_ip>
			<count>${record.count ?? 3}</count>
			<policy_evaluated>
				<disposition>none</disposition>
				<dkim>${record.dkim ?? "pass"}</dkim>
				<spf>${record.spf ?? "pass"}</spf>
				${record.extra ?? ""}
			</policy_evaluated>
		</row>
		<identifiers><header_from>${record.headerFrom ?? "example.com"}</header_from></identifiers>
		<auth_results>${
			record.auth ??
			"<dkim><domain>example.com</domain><selector>s1</selector><result>pass</result></dkim><spf><domain>example.com</domain><scope>mfrom</scope><result>pass</result></spf>"
		}</auth_results>
	</record>`;
}

function reportXml(
	options: {
		records?: string[];
		reportId?: string;
		begin?: number | string;
		end?: number | string;
		domain?: string;
		prolog?: string;
	} = {},
): string {
	return `${options.prolog ?? '<?xml version="1.0" encoding="UTF-8"?>'}
<feedback>
	<report_metadata>
		<org_name>google.com</org_name>
		<email>noreply-dmarc-support@google.com</email>
		<report_id>${options.reportId ?? "1234567890"}</report_id>
		<date_range><begin>${options.begin ?? 1764460800}</begin><end>${options.end ?? 1764547199}</end></date_range>
	</report_metadata>
	<policy_published>
		<domain>${options.domain ?? "example.com"}</domain>
		<adkim>r</adkim><aspf>r</aspf><p>none</p><sp>none</sp><pct>100</pct>
	</policy_published>
	${(options.records ?? [recordXml()]).join("\n")}
</feedback>`;
}

function zip(
	files: { name: string; content: Buffer; store?: boolean }[],
): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const file of files) {
		const name = Buffer.from(file.name);
		const data = file.store ? file.content : deflateRawSync(file.content);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(file.store ? 0 : 8, 8);
		local.writeUInt32LE(crc32(file.content), 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(file.content.length, 22);
		local.writeUInt16LE(name.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(file.store ? 0 : 8, 10);
		central.writeUInt32LE(crc32(file.content), 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(file.content.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, name, data);
		centrals.push(central, name);
		offset += local.length + name.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

function email(
	attachment: Buffer,
	contentType = "application/gzip",
	filename = "google.com!example.com!1764460800!1764547199.xml.gz",
): Uint8Array {
	const base64 = attachment.toString("base64").replace(/.{76}/g, "$&\r\n");
	return Buffer.from(
		[
			"From: noreply-dmarc-support@google.com",
			"To: dmarc-0123456789abcdef0123@in.ploy.email",
			"Subject: Report domain: example.com",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b1"',
			"",
			"--b1",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"This is an aggregate report from google.com.",
			"--b1",
			`Content-Type: ${contentType}; name="${filename}"`,
			`Content-Disposition: attachment; filename="${filename}"`,
			"Content-Transfer-Encoding: base64",
			"",
			base64,
			"--b1--",
			"",
		].join("\r\n"),
	);
}

function refusal(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(DmarcReportError);
		return (error as Error).message;
	}
	throw new Error("expected a DmarcReportError");
}

describe("extractDmarcReportXml", () => {
	test("reads a gzip attachment", () => {
		const xml = reportXml();
		expect(extractDmarcReportXml(email(gzipSync(xml)))).toEqual([xml]);
	});

	test("reads a zip attachment, deflated or stored", () => {
		const xml = reportXml();
		const archive = zip([
			{ name: "readme.txt", content: Buffer.from("not a report") },
			{ name: "report.xml", content: Buffer.from(xml) },
		]);
		expect(
			extractDmarcReportXml(email(archive, "application/zip", "r.zip")),
		).toEqual([xml]);
		const stored = zip([
			{ name: "report.xml", content: Buffer.from(xml), store: true },
		]);
		expect(
			extractDmarcReportXml(email(stored, "application/zip", "r.zip")),
		).toEqual([xml]);
	});

	test("reads raw XML, also when the declared type is wrong", () => {
		const xml = reportXml();
		expect(
			extractDmarcReportXml(
				email(Buffer.from(xml), "application/octet-stream", "report.bin"),
			),
		).toEqual([xml]);
	});

	test("reads a single-part message whose body is the report", () => {
		const xml = reportXml();
		const raw = Buffer.from(
			[
				"From: dmarc@example.net",
				"Content-Type: application/gzip",
				"Content-Transfer-Encoding: base64",
				"",
				gzipSync(xml).toString("base64"),
			].join("\r\n"),
		);
		expect(extractDmarcReportXml(raw)).toEqual([xml]);
	});

	test("returns nothing for an email without a report", () => {
		expect(
			extractDmarcReportXml(Buffer.from("Subject: hi\r\n\r\nHello there")),
		).toEqual([]);
	});

	test("refuses a gzip bomb", () => {
		const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024, 0x20));
		expect(bomb.length).toBeLessThan(1024 * 1024);
		expect(refusal(() => extractDmarcReportXml(email(bomb)))).toMatch(
			/larger than 10 MB/,
		);
	});

	test("refuses a zip bomb whose header lies about the size", () => {
		const archive = zip([
			{ name: "report.xml", content: Buffer.alloc(32 * 1024 * 1024, 0x20) },
		]);
		archive.writeUInt32LE(100, 22);
		expect(
			refusal(() =>
				extractDmarcReportXml(email(archive, "application/zip", "r.zip")),
			),
		).toMatch(/larger than 10 MB/);
	});

	test("refuses a corrupt archive", () => {
		const corrupt = Buffer.from([0x1f, 0x8b, 0x08, 0, 1, 2, 3, 4, 5]);
		expect(refusal(() => extractDmarcReportXml(email(corrupt)))).toMatch(
			/could not be read/,
		);
		const notZip = Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(40)]);
		expect(
			refusal(() =>
				extractDmarcReportXml(email(notZip, "application/zip", "r.zip")),
			),
		).toMatch(/not a valid archive/);
	});
});

describe("parseDmarcReportXml", () => {
	test("reads metadata, policy and records", () => {
		const report = parseDmarcReportXml(
			reportXml({
				records: [
					recordXml(),
					recordXml({
						ip: "2001:db8::1",
						count: 2,
						dkim: "fail",
						spf: "fail",
						headerFrom: "Example.COM.",
						auth: "<spf><domain>bounce.other.net</domain><result>softfail</result></spf>",
						extra:
							"<reason><type>forwarded</type><comment>x</comment></reason>",
					}),
				],
			}),
		);
		expect(report).toMatchObject({
			reporterOrg: "google.com",
			reporterEmail: "noreply-dmarc-support@google.com",
			reportId: "1234567890",
			beginAt: new Date(1764460800 * 1000),
			endAt: new Date(1764547199 * 1000),
			policy: {
				domain: "example.com",
				p: "none",
				sp: "none",
				pct: 100,
				adkim: "r",
				aspf: "r",
			},
			skippedRecords: 0,
		});
		expect(report.records).toEqual([
			{
				sourceIp: "209.85.220.41",
				ptr: null,
				count: 3,
				disposition: "none",
				dkim: "pass",
				spf: "pass",
				reasons: [],
				headerFrom: "example.com",
				envelopeFrom: null,
				dkimResults: [
					{ domain: "example.com", selector: "s1", result: "pass" },
				],
				spfResults: [{ domain: "example.com", scope: "mfrom", result: "pass" }],
			},
			{
				sourceIp: "2001:db8::1",
				ptr: null,
				count: 2,
				disposition: "none",
				dkim: "fail",
				spf: "fail",
				reasons: ["forwarded"],
				headerFrom: "example.com",
				envelopeFrom: null,
				dkimResults: [],
				spfResults: [
					{ domain: "bounce.other.net", scope: null, result: "softfail" },
				],
			},
		]);
	});

	test("accepts namespaced reports", () => {
		const xml = reportXml().replace(
			"<feedback>",
			'<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">',
		);
		expect(parseDmarcReportXml(xml).records).toHaveLength(1);
	});

	test("refuses an XXE attempt", () => {
		const xml = reportXml({
			prolog:
				'<?xml version="1.0"?><!DOCTYPE feedback [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
		}).replace("<org_name>google.com", "<org_name>&xxe;");
		expect(refusal(() => parseDmarcReportXml(xml))).toMatch(/DTD/);
	});

	test("refuses entity expansion (billion laughs)", () => {
		const xml = reportXml({
			prolog: `<?xml version="1.0"?><!doctype lolz [<!entity lol "lol"><!entity lol2 "&lol;&lol;&lol;&lol;">]>`,
		});
		expect(refusal(() => parseDmarcReportXml(xml))).toMatch(/DTD/);
	});

	test("refuses malformed documents", () => {
		expect(refusal(() => parseDmarcReportXml("<feedback><record>"))).toMatch(
			/well-formed|no records|reporter/,
		);
		expect(refusal(() => parseDmarcReportXml("<other/>"))).toMatch(
			/no <feedback>/,
		);
		expect(
			refusal(() => parseDmarcReportXml(reportXml({ reportId: "" }))),
		).toMatch(/report ID/);
		expect(
			refusal(() =>
				parseDmarcReportXml(reportXml({ begin: 1764547199, end: 1764460800 })),
			),
		).toMatch(/date range/);
		expect(
			refusal(() => parseDmarcReportXml(reportXml({ begin: "yesterday" }))),
		).toMatch(/date range/);
		expect(
			refusal(() =>
				parseDmarcReportXml(reportXml({ begin: 1, end: 1764547199 })),
			),
		).toMatch(/date range/);
		expect(
			refusal(() => parseDmarcReportXml(reportXml({ records: [] }))),
		).toMatch(/no records/);
		expect(
			refusal(() => parseDmarcReportXml(reportXml({ domain: "not a domain" }))),
		).toMatch(/published policy/);
	});

	test("skips invalid records and refuses a report without valid ones", () => {
		const report = parseDmarcReportXml(
			reportXml({
				records: [
					recordXml(),
					recordXml({ ip: "999.1.1.1" }),
					recordXml({ count: "-4" }),
					recordXml({ headerFrom: "bad domain!" }),
				],
			}),
		);
		expect(report.records).toHaveLength(1);
		expect(report.skippedRecords).toBe(3);
		expect(
			refusal(() =>
				parseDmarcReportXml(reportXml({ records: [recordXml({ ip: "x" })] })),
			),
		).toMatch(/no valid records/);
	});

	test("refuses too many records", () => {
		const records = Array.from({ length: MAX_DMARC_REPORT_RECORDS + 1 }, () =>
			recordXml(),
		);
		expect(refusal(() => parseDmarcReportXml(reportXml({ records })))).toMatch(
			/more than/,
		);
	});
});
