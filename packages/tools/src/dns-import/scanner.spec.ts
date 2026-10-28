import { describe, expect, test, vi } from "vitest";

import {
	lookupNameservers,
	resolveNameserverAddresses,
	scanDnsRecords,
	type DnsClientFactory,
	type DnsQueryClient,
} from "./scanner.js";

function dnsError(code: string) {
	return Object.assign(new Error(code), { code });
}

type Answers = Partial<Record<keyof DnsQueryClient, Record<string, unknown>>>;

/** A fake resolver answering from a table; unknown names return ENODATA. */
function fakeClient(
	answers: Answers,
	onQuery?: (method: string, name: string) => void,
) {
	const lookup = (method: keyof DnsQueryClient) => (name: string) => {
		onQuery?.(method, name);
		const table = answers[method] ?? {};
		const wildcard = Object.keys(table).find(
			(key) => key.startsWith("*.") && name.endsWith(key.slice(1)),
		);
		const answer = table[name] ?? (wildcard ? table[wildcard] : undefined);
		if (answer instanceof Error) {
			return Promise.reject(answer);
		}
		return answer === undefined
			? Promise.reject(dnsError("ENODATA"))
			: Promise.resolve(answer);
	};
	return {
		resolveNs: lookup("resolveNs"),
		resolve4: lookup("resolve4"),
		resolve6: lookup("resolve6"),
		resolveCname: lookup("resolveCname"),
		resolveMx: lookup("resolveMx"),
		resolveTxt: lookup("resolveTxt"),
		resolveCaa: lookup("resolveCaa"),
		resolveSrv: lookup("resolveSrv"),
		cancel: vi.fn(),
	} as unknown as DnsQueryClient;
}

const recursive = fakeClient({
	resolveNs: { "example.com": ["NS1.Old-DNS.net.", "ns2.old-dns.net"] },
	resolve4: {
		"ns1.old-dns.net": [{ address: "205.251.192.53", ttl: 300 }],
		"ns2.old-dns.net": [{ address: "205.251.195.53", ttl: 300 }],
		"ns.internal.example": [{ address: "10.0.0.53", ttl: 300 }],
		"metadata.example": [{ address: "169.254.169.254", ttl: 300 }],
		"public.example": [{ address: "8.8.4.4", ttl: 300 }],
	},
	resolve6: {
		"v6only.example": [{ address: "2001:4860:4860::8844", ttl: 300 }],
	},
});

const authoritative: Answers = {
	resolve4: {
		"example.com": [{ address: "192.0.2.10", ttl: 120 }],
	},
	resolveMx: {
		"example.com": [
			{ exchange: "mx1.mailhost.net", priority: 10 },
			{ exchange: "mx2.mailhost.net", priority: 20 },
		],
	},
	resolveTxt: {
		"example.com": [["v=spf1 include:_spf.mailhost.net ", "~all"]],
		"_dmarc.example.com": [["v=DMARC1; p=none"]],
	},
	resolveCaa: {
		// node includes a `type: "CAA"` marker that is not a tag
		"example.com": [{ critical: 0, issue: "letsencrypt.org", type: "CAA" }],
	},
	resolveCname: {
		"www.example.com": ["example.com"],
		"selector1._domainkey.example.com": [
			"selector1-example-com._domainkey.mailhost.net",
		],
	},
	resolveSrv: {
		"_autodiscover._tcp.example.com": [
			{ priority: 0, weight: 5, port: 443, name: "autodiscover.mailhost.net" },
		],
	},
	resolve6: {
		"blog.example.com": dnsError("ETIMEOUT"),
	},
};

function factoryFor(direct: DnsQueryClient) {
	const servers: string[][] = [];
	const factory: DnsClientFactory = {
		recursive: () => recursive,
		direct: (addresses) => {
			servers.push(addresses);
			return direct;
		},
	};
	return { factory, servers };
}

describe("lookupNameservers", () => {
	test("normalizes the delegated set", async () => {
		const { factory } = factoryFor(fakeClient({}));
		await expect(lookupNameservers("example.com", factory)).resolves.toEqual([
			"ns1.old-dns.net",
			"ns2.old-dns.net",
		]);
	});

	test("walks up to the enclosing zone for subdomains", async () => {
		const { factory } = factoryFor(fakeClient({}));
		await expect(
			lookupNameservers("shop.example.com", factory),
		).resolves.toEqual(["ns1.old-dns.net", "ns2.old-dns.net"]);
	});

	test("returns nothing when no zone answers", async () => {
		const { factory } = factoryFor(fakeClient({}));
		await expect(lookupNameservers("nowhere.test", factory)).resolves.toEqual(
			[],
		);
	});
});

describe("resolveNameserverAddresses", () => {
	test("refuses nameservers that resolve to private or metadata addresses", async () => {
		const { factory } = factoryFor(fakeClient({}));
		const result = await resolveNameserverAddresses(
			[
				"ns.internal.example",
				"metadata.example",
				"public.example",
				"v6only.example",
			],
			factory,
		);
		expect(result.addresses).toEqual(["8.8.4.4", "2001:4860:4860::8844"]);
		expect(result.rejected).toEqual([
			"ns.internal.example",
			"metadata.example",
		]);
	});
});

describe("scanDnsRecords", () => {
	test("queries the authoritative servers directly and maps answers", async () => {
		const queried: string[] = [];
		const direct = fakeClient(authoritative, (method, name) => {
			queried.push(`${method} ${name}`);
		});
		const { factory, servers } = factoryFor(direct);

		const result = await scanDnsRecords("example.com", { factory });

		expect(servers).toEqual([["205.251.192.53", "205.251.195.53"]]);
		expect(result.nameservers).toEqual(["ns1.old-dns.net", "ns2.old-dns.net"]);
		expect(result.records).toEqual([
			{ name: "@", type: "a", content: "192.0.2.10", ttl: 120, priority: null },
			{
				name: "@",
				type: "caa",
				content: "0 issue letsencrypt.org",
				ttl: 3600,
				priority: null,
			},
			{
				name: "@",
				type: "mx",
				content: "mx1.mailhost.net",
				ttl: 3600,
				priority: 10,
			},
			{
				name: "@",
				type: "mx",
				content: "mx2.mailhost.net",
				ttl: 3600,
				priority: 20,
			},
			{
				name: "@",
				type: "txt",
				content: "v=spf1 include:_spf.mailhost.net ~all",
				ttl: 3600,
				priority: null,
			},
			{
				name: "_autodiscover._tcp",
				type: "srv",
				content: "0 5 443 autodiscover.mailhost.net",
				ttl: 3600,
				priority: 0,
			},
			{
				name: "_dmarc",
				type: "txt",
				content: "v=DMARC1; p=none",
				ttl: 3600,
				priority: null,
			},
			{
				name: "selector1._domainkey",
				type: "cname",
				content: "selector1-example-com._domainkey.mailhost.net",
				ttl: 3600,
				priority: null,
			},
			{
				name: "www",
				type: "cname",
				content: "example.com",
				ttl: 3600,
				priority: null,
			},
		]);
		expect(result.failedQueries).toBe(1);
		expect(result.truncated).toBe(false);
		// A CNAME owner cannot hold other data, so its other types are not probed.
		expect(queried).not.toContain("resolve4 www.example.com");
		expect(queried).toContain("resolve4 mail.example.com");
	});

	test("drops answers synthesized from wildcard records", async () => {
		const { factory } = factoryFor(
			fakeClient({
				resolve4: {
					"example.com": [{ address: "192.0.2.10", ttl: 300 }],
					"*.example.com": [{ address: "192.0.2.10", ttl: 300 }],
					"shop.example.com": [{ address: "192.0.2.99", ttl: 300 }],
				},
				resolveTxt: {
					"*._domainkey.example.com": [["v=DKIM1; p="]],
					"google._domainkey.example.com": [["v=DKIM1; k=rsa; p=MIIB"]],
				},
			}),
		);

		const result = await scanDnsRecords("example.com", { factory });

		expect(result.wildcards).toEqual(["*", "*._domainkey"]);
		expect(
			result.records.map((r) => `${r.name} ${r.type} ${r.content}`),
		).toEqual([
			"@ a 192.0.2.10",
			"google._domainkey txt v=DKIM1; k=rsa; p=MIIB",
			"shop a 192.0.2.99",
		]);
	});

	test("does not query anything when every nameserver is private", async () => {
		const direct = fakeClient(authoritative);
		const { factory, servers } = factoryFor(direct);

		const result = await scanDnsRecords("example.com", {
			factory,
			nameservers: ["ns.internal.example"],
		});

		expect(servers).toEqual([]);
		expect(result.records).toEqual([]);
		expect(result.queriedServers).toBe(0);
		expect(result.rejectedNameservers).toEqual(["ns.internal.example"]);
	});

	test("caps the number of records returned", async () => {
		const { factory } = factoryFor(fakeClient(authoritative));
		const result = await scanDnsRecords("example.com", {
			factory,
			limits: { maxRecords: 2, concurrency: 1 },
		});
		expect(result.records).toHaveLength(2);
		expect(result.truncated).toBe(true);
	});

	test("stops and cancels outstanding queries when the budget runs out", async () => {
		const pending: ((error: Error) => void)[] = [];
		const hang = () =>
			new Promise<never>((_, reject) => {
				pending.push(reject);
			});
		const slow: DnsQueryClient = {
			resolveNs: hang,
			resolve4: hang,
			resolve6: hang,
			resolveMx: hang,
			resolveTxt: hang,
			resolveCaa: hang,
			resolveCname: hang,
			resolveSrv: hang,
			cancel: vi.fn(() => {
				for (const reject of pending.splice(0)) {
					reject(dnsError("ECANCELLED"));
				}
			}),
		};
		const { factory } = factoryFor(slow);

		const result = await scanDnsRecords("example.com", {
			factory,
			limits: { budgetMs: 50 },
		});

		expect(slow.cancel).toHaveBeenCalled();
		expect(result.truncated).toBe(true);
		expect(result.records).toEqual([]);
	});
});
