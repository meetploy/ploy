import { describe, expect, test, vi } from "vitest";

import {
	isDisposableDomain,
	isDisposableEmailDomainOrMailHost,
	isDisposableMailHost,
	resolveMailDomainVerdict,
} from "./mail-domain.js";

import type { MailResolver } from "./mail-domain.js";

const { cache } = vi.hoisted(() => ({ cache: new Map<string, string>() }));

vi.mock("@meetploy/cache", () => ({
	redisClient: {
		get: async (key: string) => cache.get(key) ?? null,
		set: async (key: string, value: string) => {
			cache.set(key, value);
			return "OK";
		},
	},
}));

function dnsError(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function resolver(records: {
	mx?: { exchange: string }[] | Error;
	a?: string[] | Error;
	aaaa?: string[] | Error;
}): MailResolver {
	const answer = <T>(value: T | Error | undefined) =>
		value === undefined
			? Promise.reject(dnsError("ENODATA"))
			: value instanceof Error
				? Promise.reject(value)
				: Promise.resolve(value);
	return {
		resolveMx: () => answer(records.mx),
		resolve4: () => answer(records.a),
		resolve6: () => answer(records.aaaa),
	};
}

describe("resolveMailDomainVerdict", () => {
	test("accepts a domain with a regular mail server", async () => {
		expect(
			await resolveMailDomainVerdict(
				"gmail.com",
				[],
				resolver({ mx: [{ exchange: "gmail-smtp-in.l.google.com" }] }),
			),
		).toBe("ok");
	});

	test("refuses a null MX such as example.com's", async () => {
		expect(
			await resolveMailDomainVerdict(
				"example.com",
				[],
				resolver({ mx: [{ exchange: "" }] }),
			),
		).toBe("no_mail");
	});

	test("falls back to address records when there is no MX", async () => {
		expect(
			await resolveMailDomainVerdict(
				"a.test",
				[],
				resolver({ a: ["198.51.100.1"] }),
			),
		).toBe("ok");
		expect(
			await resolveMailDomainVerdict(
				"b.test",
				[],
				resolver({ mx: dnsError("ENOTFOUND"), a: dnsError("ENOTFOUND") }),
			),
		).toBe("no_mail");
	});

	test("flags throwaway mail hosts, including admin-blocked ones", async () => {
		expect(
			await resolveMailDomainVerdict(
				"euploading.com",
				[],
				resolver({ mx: [{ exchange: "mx.smtp.is." }] }),
			),
		).toBe("disposable_mail_host");
		expect(
			await resolveMailDomainVerdict(
				"fresh.test",
				["bad-mx.test"],
				resolver({ mx: [{ exchange: "in.bad-mx.test" }] }),
			),
		).toBe("disposable_mail_host");
	});

	test("throws on DNS outages so callers fail open", async () => {
		await expect(
			resolveMailDomainVerdict(
				"gmail.com",
				[],
				resolver({ mx: dnsError("ESERVFAIL") }),
			),
		).rejects.toThrow("ESERVFAIL");
	});
});

describe("disposable domain helpers", () => {
	test("match the domain and its parents", () => {
		expect(isDisposableDomain("mailinator.com")).toBe(true);
		expect(isDisposableDomain("inbox.mailinator.com")).toBe(true);
		expect(isDisposableDomain("gmail.com")).toBe(false);
		expect(isDisposableMailHost("mx.smtp.is", [])).toBe(true);
		expect(isDisposableMailHost("mail.protonmail.ch", [])).toBe(false);
	});

	test("include throwaway domains the list does not know yet", () => {
		expect(isDisposableDomain("euploading.com")).toBe(true);
		expect(isDisposableDomain("mail.euploading.com")).toBe(true);
	});
});

describe("isDisposableEmailDomainOrMailHost", () => {
	test("refuses listed domains without a DNS lookup", async () => {
		const get = vi.spyOn(cache, "get");
		expect(await isDisposableEmailDomainOrMailHost("mailinator.com", [])).toBe(
			true,
		);
		expect(get).not.toHaveBeenCalled();
	});

	test("uses the cached mail host verdict", async () => {
		cache.set("signup_mail_domain:fresh-inbox.test", "disposable_mail_host");
		cache.set("signup_mail_domain:no-mx.test", "no_mail");
		cache.set("signup_mail_domain:gmail.com", "ok");
		expect(
			await isDisposableEmailDomainOrMailHost("fresh-inbox.test", []),
		).toBe(true);
		expect(await isDisposableEmailDomainOrMailHost("no-mx.test", [])).toBe(
			false,
		);
		expect(await isDisposableEmailDomainOrMailHost("gmail.com", [])).toBe(
			false,
		);
	});
});
