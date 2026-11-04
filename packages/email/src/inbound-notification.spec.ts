import { describe, expect, test } from "vitest";

import { parseInboundNotification } from "./inbound.js";

function notification() {
	return {
		notificationType: "Received",
		mail: {
			messageId: "ses-received-1",
			source: "sender@example.net",
			timestamp: new Date().toISOString(),
			headersTruncated: false,
			headers: [
				{ name: "From", value: "sender@example.net" },
				{ name: "Content-Type", value: "text/plain" },
			],
			commonHeaders: { from: ["sender@example.net"], subject: "Question" },
		},
		receipt: {
			recipients: ["support@example.com"],
			spfVerdict: { status: "PASS" },
			dmarcVerdict: { status: "PASS" },
			spamVerdict: { status: "PASS" },
			virusVerdict: { status: "PASS" },
			action: {
				type: "S3",
				bucketName: "inbound-test",
				objectKey: "inbound/one",
			},
		},
	};
}

describe("inbound sender notification safety", () => {
	test("retains SES receive time and authenticated human-mail eligibility", () => {
		const input = notification();
		expect(parseInboundNotification(input)).toMatchObject({
			failureNotificationsAllowed: true,
			sesReceivedAt: new Date(input.mail.timestamp),
		});
	});

	test.each([
		"spfVerdict",
		"dmarcVerdict",
		"spamVerdict",
		"virusVerdict",
	] as const)("fails closed when %s is not a pass", (verdict) => {
		const input = notification();
		input.receipt[verdict].status = "FAIL";
		expect(parseInboundNotification(input)).toMatchObject({
			failureNotificationsAllowed: false,
		});
	});

	test.each([
		["Auto-Submitted", "auto-replied"],
		["Auto-Submitted", "auto-generated"],
		["Precedence", "bulk"],
		["Precedence", "list"],
		["List-Id", "list.example.net"],
		["X-Auto-Response-Suppress", "All"],
		["Content-Type", "multipart/report; report-type=delivery-status"],
		["Content-Type", "message/delivery-status"],
	])("does not bounce automated/report mail: %s %s", (name, value) => {
		const input = notification();
		input.mail.headers.push({ name, value });
		expect(parseInboundNotification(input)).toMatchObject({
			failureNotificationsAllowed: false,
		});
	});

	test.each([
		"",
		"<>",
		"mailer-daemon@example.net",
		"postmaster+tag@example.net",
	])("does not notify an empty or bounce envelope: %s", (source) => {
		const input = notification();
		input.mail.source = source;
		expect(parseInboundNotification(input)).toMatchObject({
			failureNotificationsAllowed: false,
		});
	});

	test("allows Auto-Submitted: no", () => {
		const input = notification();
		input.mail.headers.push({ name: "Auto-Submitted", value: "no" });
		expect(parseInboundNotification(input)).toMatchObject({
			failureNotificationsAllowed: true,
		});
	});

	test("does not notify when SES did not supply a complete header block or verdicts", () => {
		const input = notification();
		input.mail.headersTruncated = true;
		expect(parseInboundNotification(input)).toMatchObject({
			failureNotificationsAllowed: false,
		});
		const { headersTruncated, ...mail } = input.mail;
		void headersTruncated;
		expect(parseInboundNotification({ ...input, mail })).toMatchObject({
			failureNotificationsAllowed: false,
		});
		const { spfVerdict, ...receipt } = notification().receipt;
		void spfVerdict;
		expect(
			parseInboundNotification({ ...notification(), receipt }),
		).toMatchObject({ failureNotificationsAllowed: false });
	});

	test.each([
		"not-a-date",
		new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
		new Date(Date.now() + 60 * 60 * 1000).toISOString(),
	])(
		"does not notify for an invalid or out-of-window SES time: %s",
		(timestamp) => {
			const input = notification();
			input.mail.timestamp = timestamp;
			expect(parseInboundNotification(input)).toMatchObject({
				failureNotificationsAllowed: false,
			});
		},
	);
});
