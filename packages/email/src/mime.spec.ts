import { describe, expect, test, vi } from "vitest";

import { messageHeader, rewriteForwardedMessage } from "./mime.js";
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

	test("reads unfolded header values", () => {
		expect(messageHeader(encode(RAW), "dkim-signature")).toBe(
			"v=1; a=rsa-sha256; d=example.com; b=abc",
		);
		expect(messageHeader(encode(RAW), "Subject")).toBe("Help");
		expect(messageHeader(encode(RAW), "Cc")).toBeNull();
	});
});

describe("emailDomainRecords", () => {
	test("adds the inbound MX only for receiving domains", () => {
		vi.stubEnv("EMAIL_AWS_REGION", "us-east-1");
		const input = {
			domain: "acme.ploy.email",
			dkimTokens: [],
			mailFromDomain: null,
			includeDmarc: false,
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
