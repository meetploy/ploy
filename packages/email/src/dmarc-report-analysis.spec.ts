import { describe, expect, test } from "vitest";

import {
	classifyDmarcSource,
	summarizeDmarcReports,
} from "./dmarc-report-analysis.js";

import type { DmarcReportInput } from "./dmarc-report-analysis.js";
import type { EmailDmarcReportRecord } from "@meetploy/db";

const NOW = new Date("2026-12-01T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const PLOY = {
	dkimTokens: ["tok1", "tok2"],
	mailFromDomain: "bounce.example.com",
};

function record(
	overrides: Partial<EmailDmarcReportRecord> = {},
): EmailDmarcReportRecord {
	return {
		sourceIp: "54.240.8.1",
		ptr: "a8-1.smtp-out.amazonses.com",
		count: 20,
		disposition: "none",
		dkim: "pass",
		spf: "pass",
		reasons: [],
		headerFrom: "example.com",
		envelopeFrom: "bounce.example.com",
		dkimResults: [{ domain: "example.com", selector: "tok1", result: "pass" }],
		spfResults: [
			{ domain: "bounce.example.com", scope: "mfrom", result: "pass" },
		],
		...overrides,
	};
}

const GOOGLE_UNSIGNED = record({
	sourceIp: "209.85.220.41",
	ptr: "mail-sor-f41.google.com",
	count: 10,
	dkim: "fail",
	spf: "fail",
	envelopeFrom: "example.com",
	dkimResults: [],
	spfResults: [{ domain: "example.com", scope: "mfrom", result: "softfail" }],
});

function daily(
	days: number,
	records: EmailDmarcReportRecord[],
): DmarcReportInput[] {
	return Array.from({ length: days }, (_, index) => ({
		reporterOrg: index % 2 === 0 ? "google.com" : "Outlook.com",
		beginAt: new Date(NOW.getTime() - (index + 1) * DAY),
		endAt: new Date(NOW.getTime() - index * DAY - 1000),
		policy: "none",
		records,
	}));
}

function summarize(reports: DmarcReportInput[]) {
	return summarizeDmarcReports("example.com", reports, {
		now: NOW,
		windowDays: 30,
		ploy: PLOY,
	});
}

describe("classifyDmarcSource", () => {
	test("recognizes Ploy Email by its DKIM selector or MAIL FROM", () => {
		expect(classifyDmarcSource(record(), PLOY).name).toBe("Ploy Email");
		expect(
			classifyDmarcSource(
				record({ dkimResults: [], envelopeFrom: "bounce.example.com" }),
				PLOY,
			).name,
		).toBe("Ploy Email");
		expect(
			classifyDmarcSource(record({ envelopeFrom: "x.example.com" }), null).name,
		).toBe("Amazon SES");
	});

	test("recognizes providers by reverse DNS, DKIM or SPF domain", () => {
		expect(classifyDmarcSource(GOOGLE_UNSIGNED, PLOY).name).toBe(
			"Google Workspace",
		);
		expect(
			classifyDmarcSource(
				record({
					ptr: null,
					envelopeFrom: "em123.example.com",
					dkimResults: [
						{ domain: "sendgrid.net", selector: "s1", result: "pass" },
					],
				}),
				PLOY,
			).name,
		).toBe("SendGrid");
		expect(
			classifyDmarcSource(
				record({
					envelopeFrom: "send.example.com",
					dkimResults: [
						{ domain: "example.com", selector: "resend", result: "pass" },
					],
				}),
				PLOY,
			).name,
		).toBe("Resend");
	});

	test("groups unknown sources by network, then IP", () => {
		const unknown = {
			envelopeFrom: "example.com",
			dkimResults: [],
			spfResults: [],
		};
		expect(
			classifyDmarcSource(
				record({ ...unknown, ptr: "mx1.mail.hoster.example.net" }),
				PLOY,
			),
		).toEqual({ key: "ptr:example.net", name: "example.net", provider: null });
		expect(
			classifyDmarcSource(
				record({ ...unknown, ptr: null, sourceIp: "192.0.2.7" }),
				PLOY,
			),
		).toEqual({ key: "ip:192.0.2.7", name: "192.0.2.7", provider: null });
	});
});

describe("summarizeDmarcReports", () => {
	test("needs a week of reports and enough mail", () => {
		const summary = summarize(daily(3, [record()]));
		expect(summary.readiness).toMatchObject({
			verdict: "insufficient_data",
			daysCovered: 3,
			messages: 60,
		});
		expect(summary.readiness.issues[0]).toMatch(/3 of the 7 days/);
	});

	test("is ready when every significant source passes aligned", () => {
		const summary = summarize(
			daily(8, [
				record(),
				// One forwarded message that broke: not the sender's fault.
				record({
					count: 1,
					dkim: "fail",
					spf: "fail",
					reasons: ["forwarded"],
					ptr: "relay.lists.example.org",
					envelopeFrom: "lists.example.org",
					dkimResults: [
						{ domain: "example.com", selector: "old", result: "fail" },
					],
					spfResults: [],
				}),
			]),
		);
		expect(summary).toMatchObject({
			reports: 8,
			reporters: ["Outlook.com", "google.com"],
			messages: 168,
			passing: 160,
			publishedPolicy: "none",
		});
		expect(summary.readiness.verdict).toBe("ready");
		expect(summary.sources[0]).toMatchObject({
			name: "Ploy Email",
			status: "pass",
			passRate: 1,
		});
		expect(summary.sources[1]).toMatchObject({
			name: "example.org",
			status: "pass",
			significant: false,
			reasons: [{ reason: "forwarded", messages: 8, domain: null }],
		});
	});

	test("lists failing sources with the reason and a fix", () => {
		const summary = summarize(daily(8, [record(), GOOGLE_UNSIGNED]));
		expect(summary.readiness.verdict).toBe("not_ready");
		const google = summary.sources.find(
			(source) => source.name === "Google Workspace",
		);
		expect(google).toMatchObject({
			status: "fail",
			significant: true,
			messages: 80,
			passing: 0,
			reasons: [
				{ reason: "no_dkim", messages: 80, domain: null },
				{ reason: "spf_failed", messages: 80, domain: "example.com" },
			],
		});
		expect(google?.hints[0]).toMatch(/not DKIM-signed/);
		expect(summary.readiness.issues).toEqual([
			expect.stringMatching(
				/^Google Workspace: 100% of 80 messages fail DMARC/,
			),
		]);
	});

	test("explains DKIM and SPF that pass but do not align", () => {
		const summary = summarize(
			daily(8, [
				record(),
				record({
					ptr: "o1.ptr123.sendgrid.net",
					dkim: "fail",
					spf: "fail",
					envelopeFrom: "em123.sendgrid.net",
					dkimResults: [
						{ domain: "sendgrid.net", selector: "s1", result: "pass" },
					],
					spfResults: [
						{ domain: "em123.sendgrid.net", scope: "mfrom", result: "pass" },
					],
				}),
			]),
		);
		const sendgrid = summary.sources.find(
			(source) => source.name === "SendGrid",
		);
		expect(sendgrid?.reasons.map((entry) => entry.reason)).toEqual([
			"dkim_not_aligned",
			"spf_not_aligned",
		]);
		expect(sendgrid?.hints[0]).toMatch(
			/signs with sendgrid.net, not example.com/,
		);
	});

	test("ignores a tiny failing source but not a low overall pass rate", () => {
		const tiny = record({
			sourceIp: "192.0.2.1",
			ptr: null,
			count: 1,
			dkim: "fail",
			spf: "fail",
			envelopeFrom: "example.com",
			dkimResults: [],
			spfResults: [],
		});
		const ready = summarize(daily(8, [record({ count: 200 }), tiny]));
		expect(ready.readiness.verdict).toBe("ready");
		expect(ready.sources[1]).toMatchObject({
			status: "minor",
			significant: false,
		});

		const many = Array.from({ length: 10 }, (_, index) => ({
			...tiny,
			sourceIp: `192.0.2.${index + 10}`,
			count: 1,
		}));
		const scattered = summarize(daily(8, [record({ count: 150 }), ...many]));
		expect(scattered.readiness.verdict).toBe("not_ready");
		expect(scattered.readiness.issues[0]).toMatch(/spread over small sources/);
	});

	test("reports an enforced policy and leaves out old reports", () => {
		const reports = daily(8, [record()]).map((report) => ({
			...report,
			policy: "reject",
		}));
		const old = {
			...reports[0],
			beginAt: new Date(NOW.getTime() - 60 * DAY),
			endAt: new Date(NOW.getTime() - 59 * DAY),
		};
		const summary = summarize([...reports, old]);
		expect(summary.reports).toBe(8);
		expect(summary.readiness.verdict).toBe("enforced");
	});

	test("summarizes no data", () => {
		const summary = summarize([]);
		expect(summary).toMatchObject({
			reports: 0,
			messages: 0,
			passRate: null,
			sources: [],
			firstReportAt: null,
		});
		expect(summary.readiness.verdict).toBe("insufficient_data");
	});
});
