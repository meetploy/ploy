import dns from "dns/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { flattenCname, resolveFlattened } from "./flatten.js";

function dnsError(code: string): Error {
	return Object.assign(new Error(`query ${code}`), { code });
}

describe("resolveFlattened", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("follows the CNAME chain to its addresses", async () => {
		vi.spyOn(dns, "resolveCname").mockImplementation(async (name) =>
			name === "handler.ploy.io"
				? ["edge.ploy.io"]
				: await Promise.reject(dnsError(dns.NODATA)),
		);
		vi.spyOn(dns, "resolve4").mockResolvedValue(["203.0.113.10"]);
		vi.spyOn(dns, "resolve6").mockRejectedValue(dnsError(dns.NODATA));

		await expect(resolveFlattened("handler.ploy.io")).resolves.toEqual({
			a: ["203.0.113.10"],
			aaaa: [],
		});
		expect(dns.resolve4).toHaveBeenCalledWith("edge.ploy.io");
	});

	it("treats NXDOMAIN as no records", async () => {
		vi.spyOn(dns, "resolveCname").mockRejectedValue(dnsError(dns.NOTFOUND));
		vi.spyOn(dns, "resolve4").mockRejectedValue(dnsError(dns.NOTFOUND));
		vi.spyOn(dns, "resolve6").mockRejectedValue(dnsError(dns.NOTFOUND));

		await expect(resolveFlattened("gone.example.net")).resolves.toEqual({
			a: [],
			aaaa: [],
		});
	});

	it.each([dns.SERVFAIL, dns.TIMEOUT, dns.CONNREFUSED])(
		"throws on %s instead of returning no addresses",
		async (code) => {
			vi.spyOn(dns, "resolveCname").mockRejectedValue(dnsError(dns.NODATA));
			vi.spyOn(dns, "resolve4").mockRejectedValue(dnsError(code));
			vi.spyOn(dns, "resolve6").mockResolvedValue([]);

			await expect(resolveFlattened("handler.ploy.io")).rejects.toThrow(
				"Could not resolve handler.ploy.io for the apex CNAME record",
			);
		},
	);

	it("throws when the CNAME lookup itself fails", async () => {
		vi.spyOn(dns, "resolveCname").mockRejectedValue(dnsError(dns.SERVFAIL));
		vi.spyOn(dns, "resolve4").mockResolvedValue(["203.0.113.10"]);
		vi.spyOn(dns, "resolve6").mockResolvedValue([]);

		await expect(resolveFlattened("handler.ploy.io")).rejects.toThrow(
			"Could not resolve",
		);
	});
});

describe("flattenCname", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("answers with nothing when a lookup fails", async () => {
		vi.spyOn(dns, "resolveCname").mockRejectedValue(dnsError(dns.SERVFAIL));
		vi.spyOn(dns, "resolve4").mockRejectedValue(dnsError(dns.SERVFAIL));

		await expect(
			flattenCname("example.com", "handler.ploy.io", 1),
		).resolves.toEqual([]);
	});
});
