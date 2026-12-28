import { describe, expect, it } from "vitest";

import { describeDmarcSender, dmarcOtherSendersAdvice } from "./email-dmarc.js";

describe("describeDmarcSender", () => {
	it("names the record and its kind", () => {
		expect(
			describeDmarcSender({
				kind: "spf",
				name: "example.com",
				detail: "include:_spf.google.com",
				service: "Google Workspace",
			}),
		).toBe("include:_spf.google.com (SPF at example.com)");
		expect(
			describeDmarcSender({
				kind: "dkim",
				name: "google._domainkey.example.com",
				detail: "google._domainkey",
				service: "Google Workspace",
			}),
		).toBe("google._domainkey.example.com (DKIM)");
	});
});

describe("dmarcOtherSendersAdvice", () => {
	it("explains the policy for each setting", () => {
		expect(dmarcOtherSendersAdvice("auto", "none")).toMatch(
			/^Ploy set DMARC to p=none/,
		);
		expect(dmarcOtherSendersAdvice("none", "none")).toMatch(
			/^DMARC is set to p=none/,
		);
		expect(dmarcOtherSendersAdvice("reject", "reject")).toMatch(
			/receivers reject mail from these services/,
		);
		expect(dmarcOtherSendersAdvice("quarantine", "quarantine")).toMatch(
			/receivers quarantine mail from these services/,
		);
	});
});
