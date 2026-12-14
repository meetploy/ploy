import { describe, expect, test } from "vitest";

import { EmailDmarcPolicy } from "@meetploy/db";

import {
	chooseDmarcPolicy,
	detectDmarcPolicy,
	detectOtherSenders,
	dmarcRecordPolicy,
	managedDmarcRecord,
} from "./dmarc.js";

import type { DmarcZoneRecord } from "./dmarc.js";

const DOMAIN = "example.com";

function record(
	name: string,
	type: string,
	content: string,
	ployEmail = false,
): DmarcZoneRecord {
	return { name, type, content, ployEmail };
}

/** What Ploy Email writes for example.com, plus what the customer adds. */
function detect(...records: DmarcZoneRecord[]) {
	return detectOtherSenders({
		domain: DOMAIN,
		dkimTokens: ["tok1", "tok2"],
		mailFromDomain: `bounce.${DOMAIN}`,
		platformDomain: "ploy.email",
		records: [
			record(
				`tok1._domainkey.${DOMAIN}`,
				"cname",
				"tok1.dkim.amazonses.com",
				true,
			),
			record(
				`bounce.${DOMAIN}`,
				"mx",
				"feedback-smtp.us-east-1.amazonses.com",
				true,
			),
			record(
				`bounce.${DOMAIN}`,
				"txt",
				"v=spf1 include:amazonses.com -all",
				true,
			),
			record(DOMAIN, "mx", "inbound-smtp.us-east-1.amazonaws.com", true),
			record(`_dmarc.${DOMAIN}`, "txt", "v=DMARC1; p=none;", true),
			...records,
		],
	});
}

function details(...records: DmarcZoneRecord[]) {
	return detect(...records).map(
		({ kind, detail, service }) => `${kind} ${detail} ${service ?? "-"}`,
	);
}

describe("detectOtherSenders", () => {
	test("finds nothing in a zone with only Ploy's records and web records", () => {
		expect(
			detect(
				record(DOMAIN, "a", "203.0.113.10"),
				record(`www.${DOMAIN}`, "cname", "edge.ploy.app"),
				record(DOMAIN, "txt", "google-site-verification=abc"),
			),
		).toEqual([]);
	});

	describe("SPF at the domain", () => {
		test.each([
			"v=spf1 -all",
			"v=spf1 ~all",
			"v=spf1 include:amazonses.com -all",
			"v=spf1 include:eu-west-1.amazonses.com ~all",
			"v=spf1 include:_spf.ploy.email -all",
			"v=spf1 redirect=amazonses.com",
			"v=spf1 -ip4:198.51.100.1 -all",
			"v=spf1 ~include:_spf.google.com -all",
			"v=spf1 ?ip4:198.51.100.1 -all",
			"v=spf1 exp=explain.example.com -all",
			'"v=spf1 " "-all"',
		])("allows %s", (spf) => {
			expect(detect(record(DOMAIN, "txt", spf))).toEqual([]);
		});

		test.each([
			[
				"v=spf1 include:_spf.google.com ~all",
				"spf include:_spf.google.com Google Workspace",
			],
			[
				"v=spf1 include:spf.protection.outlook.com -all",
				"spf include:spf.protection.outlook.com Microsoft 365",
			],
			[
				"v=spf1 +include:sendgrid.net -all",
				"spf include:sendgrid.net SendGrid",
			],
			["v=spf1 include:mailgun.org ~all", "spf include:mailgun.org Mailgun"],
			[
				"v=spf1 include:spf.mtasv.net ~all",
				"spf include:spf.mtasv.net Postmark",
			],
			["v=spf1 include:spf.brevo.com ~all", "spf include:spf.brevo.com Brevo"],
			[
				"v=spf1 include:servers.mcsv.net ~all",
				"spf include:servers.mcsv.net Mailchimp",
			],
			["v=spf1 include:spf.example.net -all", "spf include:spf.example.net -"],
			["v=spf1 a -all", "spf a -"],
			["v=spf1 mx -all", "spf mx -"],
			["v=spf1 a:mail.example.com -all", "spf a:mail.example.com -"],
			["v=spf1 ip4:198.51.100.0/24 -all", "spf ip4:198.51.100.0/24 -"],
			["v=spf1 ip6:2001:db8::/32 -all", "spf ip6:2001:db8::/32 -"],
			["v=spf1 ptr -all", "spf ptr -"],
			[
				"v=spf1 exists:%{i}.spf.example.net -all",
				"spf exists:%{i}.spf.example.net -",
			],
			[
				"v=spf1 redirect=_spf.google.com",
				"spf redirect=_spf.google.com Google Workspace",
			],
		])("flags %s", (spf, expected) => {
			expect(details(record(DOMAIN, "txt", spf))).toEqual([expected]);
		});

		test("lists every authorizing term of one record", () => {
			const senders = detect(
				record(
					DOMAIN,
					"txt",
					'"v=spf1 include:amazonses.com include:_spf.google.com ip4:198.51.100.7 ~all"',
				),
			);
			expect(senders.map((sender) => sender.detail)).toEqual([
				"include:_spf.google.com",
				"ip4:198.51.100.7",
			]);
			expect(senders[0]).toMatchObject({
				kind: "spf",
				name: DOMAIN,
				value:
					"v=spf1 include:amazonses.com include:_spf.google.com ip4:198.51.100.7 ~all",
			});
		});

		test("ignores TXT records that are not SPF", () => {
			expect(detect(record(DOMAIN, "txt", "v=spf10 include:x.com"))).toEqual(
				[],
			);
		});
	});

	describe("DKIM", () => {
		test("allows Ploy's DKIM tokens, even when the customer added them", () => {
			expect(
				detect(
					record(
						`tok2._domainkey.${DOMAIN}`,
						"cname",
						"tok2.dkim.amazonses.com",
					),
				),
			).toEqual([]);
		});

		test.each([
			[
				"google._domainkey",
				"txt",
				"v=DKIM1; k=rsa; p=MIIB",
				"dkim google._domainkey Google Workspace",
			],
			[
				"selector1._domainkey",
				"cname",
				"selector1-example-com._domainkey.example.onmicrosoft.com",
				"dkim selector1._domainkey Microsoft 365",
			],
			[
				"resend._domainkey",
				"txt",
				"p=MIGfMA0",
				"dkim resend._domainkey Resend",
			],
			[
				"s1._domainkey",
				"cname",
				"s1.domainkey.u123.wl.sendgrid.net",
				"dkim s1._domainkey SendGrid",
			],
			[
				"20230601pm._domainkey",
				"txt",
				"k=rsa;p=MIGf",
				"dkim 20230601pm._domainkey -",
			],
			[
				"abc._domainkey",
				"cname",
				"abc.dkim.amazonses.com",
				"dkim abc._domainkey Amazon SES",
			],
			[
				"krs._domainkey",
				"cname",
				"krs.mailgun.org",
				"dkim krs._domainkey Mailgun",
			],
		])("flags %s", (selector, type, content, expected) => {
			expect(details(record(`${selector}.${DOMAIN}`, type, content))).toEqual([
				expected,
			]);
		});

		test("ignores revoked keys and non-key records", () => {
			expect(
				detect(
					record(`old._domainkey.${DOMAIN}`, "txt", "v=DKIM1; p="),
					record(`_domainkey.${DOMAIN}`, "txt", "o=-"),
					record(`odd._domainkey.${DOMAIN}`, "a", "203.0.113.1"),
				),
			).toEqual([]);
		});

		test("flags keys of subdomains", () => {
			expect(
				details(record(`k1._domainkey.news.${DOMAIN}`, "txt", "k=rsa; p=MIGf")),
			).toEqual(["dkim k1._domainkey -"]);
		});
	});

	describe("MX at the domain", () => {
		test.each([
			["aspmx.l.google.com.", "Google Workspace"],
			["smtp.google.com", "Google Workspace"],
			["example-com.mail.protection.outlook.com", "Microsoft 365"],
			["mxa.mailgun.org", "Mailgun"],
			["mx.zoho.eu", "Zoho Mail"],
			["in1-smtp.messagingengine.com", "Fastmail"],
			["mail.protonmail.ch", "Proton Mail"],
			["mx.example.net", null],
		])("flags %s", (host, service) => {
			const [sender] = detect(record(DOMAIN, "mx", host));
			expect(sender).toMatchObject({
				kind: "mx",
				name: DOMAIN,
				detail: host.replace(/\.$/, ""),
				service,
			});
		});

		test("allows Ploy's inbound MX in any region, a null MX and subdomain MX", () => {
			expect(
				detect(
					record(DOMAIN, "MX", "inbound-smtp.eu-west-1.amazonaws.com."),
					record(DOMAIN, "mx", "."),
					record(`support.${DOMAIN}`, "mx", "mx.example.net"),
				),
			).toEqual([]);
		});
	});

	describe("subdomains", () => {
		test("flags SPF at subdomains Ploy does not own, SES included", () => {
			expect(
				details(
					record(`send.${DOMAIN}`, "txt", "v=spf1 include:amazonses.com ~all"),
					record(`news.${DOMAIN}`, "txt", "v=spf1 include:mailgun.org ~all"),
				),
			).toEqual([
				"subdomain_spf include:mailgun.org Mailgun",
				"subdomain_spf include:amazonses.com Amazon SES",
			]);
		});

		test("allows SPF that authorizes nothing and Ploy's MAIL FROM domain", () => {
			expect(
				detect(
					record(`nomail.${DOMAIN}`, "txt", "v=spf1 -all"),
					record(
						`bounce.${DOMAIN}`,
						"txt",
						"v=spf1 include:other.example -all",
					),
				),
			).toEqual([]);
		});

		test("flags CNAMEs to email services, not to other hosts", () => {
			expect(
				details(
					record(`em1234.${DOMAIN}`, "cname", "u1234.wl.sendgrid.net"),
					record(`pm-bounces.${DOMAIN}`, "cname", "pm.mtasv.net."),
					record(`docs.${DOMAIN}`, "cname", "docs.example.net"),
				),
			).toEqual([
				"subdomain_cname u1234.wl.sendgrid.net SendGrid",
				"subdomain_cname pm.mtasv.net Postmark",
			]);
		});

		test("skips subdomains with a DMARC policy of their own", () => {
			expect(
				detect(
					record(`_dmarc.news.${DOMAIN}`, "txt", "v=DMARC1; p=none"),
					record(`news.${DOMAIN}`, "txt", "v=spf1 include:mailgun.org ~all"),
					record(`k1._domainkey.news.${DOMAIN}`, "txt", "p=MIGf"),
					record(`em1.eu.news.${DOMAIN}`, "cname", "u1.wl.sendgrid.net"),
				),
			).toEqual([]);
		});

		test("skips records outside the domain and records Ploy Email wrote", () => {
			expect(
				detectOtherSenders({
					domain: `mail.${DOMAIN}`,
					dkimTokens: [],
					mailFromDomain: null,
					platformDomain: "ploy.email",
					records: [
						record(DOMAIN, "mx", "aspmx.l.google.com"),
						record(DOMAIN, "txt", "v=spf1 include:_spf.google.com ~all"),
						record(
							`x._domainkey.mail.${DOMAIN}`,
							"cname",
							"x.dkim.amazonses.com",
							true,
						),
						record(
							`bounce.mail.${DOMAIN}`,
							"txt",
							"v=spf1 include:mailgun.org -all",
						),
					],
				}),
			).toEqual([]);
		});
	});

	test("is case-insensitive and sorted", () => {
		expect(
			details(
				record(`Google._DomainKey.${DOMAIN.toUpperCase()}.`, "TXT", "p=MIIB"),
				record(DOMAIN.toUpperCase(), "MX", "ASPMX.L.GOOGLE.COM."),
				record(DOMAIN, "TXT", "V=SPF1 INCLUDE:_SPF.GOOGLE.COM ~ALL"),
			),
		).toEqual([
			"mx aspmx.l.google.com Google Workspace",
			"spf INCLUDE:_SPF.GOOGLE.COM Google Workspace",
			"dkim google._domainkey Google Workspace",
		]);
	});
});

describe("detectDmarcPolicy", () => {
	test("rejects when Ploy is the only sender", () => {
		expect(
			detectDmarcPolicy({
				domain: DOMAIN,
				dkimTokens: ["tok1"],
				mailFromDomain: `bounce.${DOMAIN}`,
				platformDomain: "ploy.email",
				records: [record(DOMAIN, "txt", "v=spf1 include:amazonses.com -all")],
			}),
		).toEqual({ policy: "reject", otherSenders: [] });
	});

	test("monitors only when another sender is found", () => {
		const result = detectDmarcPolicy({
			domain: DOMAIN,
			dkimTokens: ["tok1"],
			mailFromDomain: `bounce.${DOMAIN}`,
			platformDomain: "ploy.email",
			records: [record(DOMAIN, "mx", "aspmx.l.google.com")],
		});
		expect(result.policy).toBe("none");
		expect(result.otherSenders).toHaveLength(1);
	});
});

describe("chooseDmarcPolicy", () => {
	const google = detect(record(DOMAIN, "mx", "aspmx.l.google.com"));

	test.each([
		[EmailDmarcPolicy.AUTO, [], "reject"],
		[EmailDmarcPolicy.AUTO, google, "none"],
		[EmailDmarcPolicy.AUTO, null, "none"],
		[EmailDmarcPolicy.NONE, [], "none"],
		[EmailDmarcPolicy.QUARANTINE, google, "quarantine"],
		[EmailDmarcPolicy.REJECT, google, "reject"],
		[EmailDmarcPolicy.REJECT, null, "reject"],
	] as const)("%s with %j senders is %s", (setting, senders, policy) => {
		expect(
			chooseDmarcPolicy(setting, senders === null ? null : [...senders]),
		).toBe(policy);
	});
});

describe("managedDmarcRecord", () => {
	test("writes each policy", () => {
		expect(managedDmarcRecord("none")).toBe("v=DMARC1; p=none;");
		expect(managedDmarcRecord("reject")).toBe(
			"v=DMARC1; p=reject; sp=reject; adkim=r; aspf=r",
		);
		expect(managedDmarcRecord("quarantine")).toBe(
			"v=DMARC1; p=quarantine; sp=quarantine; adkim=r; aspf=r",
		);
		expect(managedDmarcRecord("reject", { rua: "r@example.net" })).toBe(
			"v=DMARC1; p=reject; sp=reject; adkim=r; aspf=r; rua=mailto:r@example.net",
		);
	});

	test("reads the policy back", () => {
		expect(dmarcRecordPolicy(managedDmarcRecord("reject"))).toBe("reject");
		expect(dmarcRecordPolicy('"v=DMARC1; p=Quarantine"')).toBe("quarantine");
		expect(dmarcRecordPolicy("v=DMARC1; sp=reject")).toBeNull();
	});
});
