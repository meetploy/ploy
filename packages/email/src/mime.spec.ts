import { describe, expect, test, vi } from "vitest";

import {
	buildRelayedReply,
	decodeHeaderWords,
	encodeHeaderWords,
	isAutomaticMessage,
	messageHeader,
	messageIds,
	replyReferences,
	rewriteForwardedMessage,
} from "./mime.js";
import { emailDomainRecords } from "./records.js";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => Buffer.from(bytes).toString("latin1");

const RAW = [
	"Received: from mx.example.com",
	"DKIM-Signature: v=1; a=rsa-sha256; d=example.com;",
	"\tb=abc",
	'From: "Jane" <jane@example.com>',
	"Reply-To: jane@example.com",
	"To: support@acme.ploy.email",
	"Subject: Help",
	"Message-ID: <abc@example.com>",
	"X-SES-Spam-Verdict: PASS",
	"",
	"Body line\r\n\r\nwith a blank line",
].join("\r\n");

describe("header words", () => {
	test("decodes base64 and quoted-printable encoded-words", () => {
		expect(
			decodeHeaderWords("=?UTF-8?B?Q2Fmw6k=?= =?utf-8?Q?_ol=C3=A9?= done"),
		).toBe("Café olé done");
		expect(decodeHeaderWords("Plain")).toBe("Plain");
	});

	test("decodes raw UTF-8", () => {
		expect(
			decodeHeaderWords(Buffer.from("Café", "utf8").toString("latin1")),
		).toBe("Café");
	});

	test("encodes non-ASCII values and round-trips them", () => {
		expect(encodeHeaderWords("Plain")).toBe("Plain");
		const long = "[Zoë <zoe@example.com>] ".repeat(4);
		const encoded = encodeHeaderWords(long);
		expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
		expect(decodeHeaderWords(encoded.replace(/\r\n /g, " "))).toBe(long);
	});
});

describe("rewriteForwardedMessage", () => {
	test("replaces identity and trace headers and keeps the body", () => {
		const rewritten = decode(
			rewriteForwardedMessage(encode(RAW), {
				from: '"Jane via Ploy" <support@acme.ploy.email>',
				replyTo: '"Jane" <jane@example.com>',
				headers: { "X-Ticket": "42" },
			}),
		);
		const [header, ...body] = rewritten.split("\r\n\r\n");
		expect(header.split("\r\n")).toEqual([
			'From: "Jane via Ploy" <support@acme.ploy.email>',
			'Reply-To: "Jane" <jane@example.com>',
			"X-Ticket: 42",
			"To: support@acme.ploy.email",
			"Subject: Help",
			"Message-ID: <abc@example.com>",
		]);
		expect(body.join("\r\n\r\n")).toBe("Body line\r\n\r\nwith a blank line");
	});

	test("points every reply at the relay address", () => {
		const raw = encode(
			[
				'From: "Jane" <jane@example.com>',
				"To: support@acme.com",
				"Cc: boss@example.com,",
				" other@example.com",
				"Mail-Followup-To: jane@example.com",
				"Disposition-Notification-To: jane@example.com",
				"Subject: Help",
				"",
				"Body",
			].join("\r\n"),
		);
		const rewritten = decode(
			rewriteForwardedMessage(raw, {
				from: '"Jane via Ploy" <support@acme.com>',
				replyTo: "support+ploy-abc@acme.com",
				to: "me@example.org",
			}),
		);
		expect(rewritten.split("\r\n\r\n")[0].split("\r\n")).toEqual([
			'From: "Jane via Ploy" <support@acme.com>',
			"Reply-To: support+ploy-abc@acme.com",
			"To: me@example.org",
			"Subject: Help",
		]);
	});

	test("drops the original provider's trace and spam-filter headers", () => {
		const raw = encode(
			[
				'From: "Jane" <jane@icloud.com>',
				"To: support@acme.com",
				"X-ICL-RepId: 01a2304e",
				"Content-Type: multipart/alternative;",
				'\tboundary="b1"',
				"Mime-Version: 1.0",
				"Subject: Help",
				"Date: Tue, 1 Dec 2026 06:35:55 +0000",
				"In-Reply-To: <older@example.com>",
				"X-Mailer: Apple Mail (2.3864)",
				"X-Proofpoint-Spam-Details-Enc: AW1haW4tMjYx",
				" MjAxMDAyNSBTYWx0ZWRfX",
				"X-Microsoft-Antispam: BCL:0;",
				"X-Spam-Status: No",
				"List-Unsubscribe: <mailto:leave@example.com>",
				"Mail-Followup-To: jane@icloud.com",
				"",
				"--b1",
			].join("\r\n"),
		);
		const rewritten = decode(
			rewriteForwardedMessage(raw, {
				from: '"Jane via Ploy" <support@acme.com>',
				replyTo: '"Jane" <jane@icloud.com>',
			}),
		);
		expect(rewritten.split("\r\n\r\n")[0].split("\r\n")).toEqual([
			'From: "Jane via Ploy" <support@acme.com>',
			'Reply-To: "Jane" <jane@icloud.com>',
			"To: support@acme.com",
			"Content-Type: multipart/alternative;",
			'\tboundary="b1"',
			"Mime-Version: 1.0",
			"Subject: Help",
			"Date: Tue, 1 Dec 2026 06:35:55 +0000",
			"In-Reply-To: <older@example.com>",
		]);
	});

	test("reads unfolded header values", () => {
		expect(messageHeader(encode(RAW), "dkim-signature")).toBe(
			"v=1; a=rsa-sha256; d=example.com; b=abc",
		);
		expect(messageHeader(encode(RAW), "Subject")).toBe("Help");
		expect(messageHeader(encode(RAW), "Cc")).toBeNull();
	});
});

describe("relayed replies", () => {
	const REPLY = [
		"Received: from mail.example.org",
		"DKIM-Signature: v=1; d=example.org; b=abc",
		"From: Me <me@example.org>",
		"Sender: me@example.org",
		"To: support+ploy-abc@acme.com",
		"Cc: support@acme.com",
		"Subject: Re: Help",
		"Date: Thu, 29 Oct 2026 12:00:00 +0000",
		"Message-ID: <reply@example.org>",
		"X-Mailer: Apple Mail",
		"Disposition-Notification-To: me@example.org",
		"MIME-Version: 1.0",
		'Content-Type: multipart/alternative; boundary="b"',
		"",
		"--b\r\nContent-Type: text/plain\r\n\r\nShips today\r\n--b--",
	].join("\r\n");

	test("keeps only the subject, date and MIME headers", () => {
		const rebuilt = decode(
			buildRelayedReply(encode(REPLY), {
				from: '"Acme" <support@acme.com>',
				to: '"Jane" <jane@example.com>',
				inReplyTo: "<abc@example.com>",
				references: ["<older@example.com>", "<abc@example.com>"],
			}),
		);
		const [header, ...body] = rebuilt.split("\r\n\r\n");
		expect(header.split("\r\n")).toEqual([
			'From: "Acme" <support@acme.com>',
			'To: "Jane" <jane@example.com>',
			"In-Reply-To: <abc@example.com>",
			"References: <older@example.com>",
			" <abc@example.com>",
			"Subject: Re: Help",
			"Date: Thu, 29 Oct 2026 12:00:00 +0000",
			"MIME-Version: 1.0",
			'Content-Type: multipart/alternative; boundary="b"',
		]);
		expect(rebuilt).not.toContain("example.org");
		expect(body.join("\r\n\r\n")).toBe(
			"--b\r\nContent-Type: text/plain\r\n\r\nShips today\r\n--b--",
		);
	});

	test("recognizes automatic messages", () => {
		expect(isAutomaticMessage(encode(REPLY))).toBe(false);
		expect(
			isAutomaticMessage(encode("Auto-Submitted: no\r\nSubject: Hi\r\n\r\nx")),
		).toBe(false);
		expect(
			isAutomaticMessage(
				encode("Auto-Submitted: auto-replied\r\nSubject: Away\r\n\r\nx"),
			),
		).toBe(true);
		expect(
			isAutomaticMessage(encode("Precedence: bulk\r\nSubject: News\r\n\r\nx")),
		).toBe(true);
	});

	test("builds References from the original's thread", () => {
		const raw = encode(
			"References: <a@x.com>\r\n <b@x.com>\r\nSubject: Re: Hi\r\n\r\nx",
		);
		expect(replyReferences(raw, "<c@x.com>")).toEqual([
			"<a@x.com>",
			"<b@x.com>",
			"<c@x.com>",
		]);
		expect(replyReferences(raw, "<b@x.com>")).toEqual([
			"<a@x.com>",
			"<b@x.com>",
		]);
		expect(messageIds("not an id")).toEqual([]);
	});
});

describe("emailDomainRecords", () => {
	test("adds the inbound MX only for receiving domains", () => {
		vi.stubEnv("EMAIL_AWS_REGION", "us-east-1");
		const input = {
			domain: "acme.ploy.email",
			dkimTokens: [],
			mailFromDomain: null,
			dmarc: null,
		};
		expect(emailDomainRecords({ ...input, receiving: false })).toEqual([]);
		expect(emailDomainRecords({ ...input, receiving: true })).toEqual([
			{
				purpose: "inbound_mx",
				type: "MX",
				name: "acme.ploy.email",
				value: "inbound-smtp.us-east-1.amazonaws.com",
				priority: 10,
				optional: false,
			},
		]);
		vi.unstubAllEnvs();
	});
});
