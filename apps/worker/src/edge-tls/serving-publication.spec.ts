import { describe, expect, it, vi } from "vitest";

import { observeServingPublication } from "./serving-publication.js";

import type {
	PlannedPublication,
	PublicationQuery,
} from "./serving-publication.js";

const host = "canary.probe.example.test";
const plan: PlannedPublication = {
	known: true,
	families: ["ipv4"],
	aliasTargets: [],
	proxied: false,
	digest: "synthetic-plan",
	retentionMs: 300000,
};
const signal = () => new AbortController().signal;
const nodata = (name: string, type: number) => ({
	Status: 0,
	TC: false,
	Question: [{ name, type }],
	Authority: [
		{
			name: "example.test.",
			type: 6,
			TTL: 300,
			data: "ns.example.test. hostmaster.example.test. 1 60 60 300 300",
		},
	],
});
const answer = (name: string, type: number, data: string) => ({
	Status: 0,
	TC: false,
	Question: [{ name, type }],
	Answer: [{ name, type, TTL: 300, data }],
});

function query(
	options: {
		ipv6?: boolean;
		alias?: boolean;
		service?: number;
		failure?: boolean;
		noSoa?: boolean;
	} = {},
): PublicationQuery {
	return async (resolver, name, type) => {
		if (options.failure && type === 28) {
			return { ...nodata(name, type), Status: 2 };
		}
		if (options.service === type) {
			return answer(name, type, "1 . ipv6hint=2001:db8::1");
		}
		if (options.alias && name === host && [5, 64, 65].includes(type)) {
			return {
				Status: 0,
				TC: false,
				Question: [{ name, type }],
				Answer: [{ name, type: 5, TTL: 300, data: "edge.example.test." }],
			};
		}
		if (type === 1) {
			return answer(name, type, "192.0.2.1");
		}
		if (options.ipv6 && type === 28 && resolver === "secondary") {
			return answer(name, type, "2001:db8::1");
		}
		if (options.noSoa) {
			return { Status: 0, TC: false, Question: [{ name, type }] };
		}
		return nodata(name, type);
	};
}

function registerPublicationTests() {
	describe("server-derived publication families", () => {
		it("allows only a complete validated A-only snapshot", async () => {
			const result = await observeServingPublication(
				host,
				["primary", "secondary"],
				plan,
				signal(),
				query(),
			);
			expect(result.status).toBe("validated");
			expect(result.families).toEqual(["ipv4"]);
			expect(result.addresses).toEqual(["192.0.2.1"]);
			expect(result.expiresAtMs).toBeGreaterThan(result.observedAtMs);
		});
		it("requires IPv6 if any effective resolver advertises AAAA", async () => {
			const result = await observeServingPublication(
				host,
				["primary", "secondary"],
				plan,
				signal(),
				query({ ipv6: true }),
			);
			expect(result.families).toEqual(["ipv4", "ipv6"]);
			expect(result.ipv6RetentionMs).toBe(300000);
		});
		it("cannot omit planned IPv6 even while current records are A-only", async () => {
			const result = await observeServingPublication(
				host,
				["primary"],
				{ ...plan, families: ["ipv4", "ipv6"] },
				signal(),
				query(),
			);
			expect(result.families).toEqual(["ipv4", "ipv6"]);
		});
		it("does not convert SERVFAIL into AAAA absence", async () => {
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						plan,
						signal(),
						query({ failure: true }),
					)
				).status,
			).toBe("unknown");
		});
		it("does not convert a resolver timeout into IPv4-only", async () => {
			const timeout: PublicationQuery = async () => {
				throw new Error("synthetic timeout");
			};
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						plan,
						signal(),
						timeout,
					)
				).status,
			).toBe("unknown");
		});
		it.each([64, 65])(
			"declares unknown for unimplemented service binding/hints type %i",
			async (type) => {
				expect(
					(
						await observeServingPublication(
							host,
							["primary"],
							plan,
							signal(),
							query({ service: type }),
						)
					).status,
				).toBe("unknown");
			},
		);
		it("requires authoritative NODATA metadata rather than an empty answer", async () => {
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						plan,
						signal(),
						query({ noSoa: true }),
					)
				).status,
			).toBe("unknown");
		});
		it("follows and binds a full alias path and its effective families", async () => {
			const result = await observeServingPublication(
				host,
				["primary", "secondary"],
				plan,
				signal(),
				query({ alias: true, ipv6: true }),
			);
			expect(result.status).toBe("validated");
			expect(result.aliases).toEqual(["edge.example.test"]);
			expect(result.families).toEqual(["ipv4", "ipv6"]);
		});
		it("rejects alias cycles and incomplete proxy paths", async () => {
			const loop: PublicationQuery = async (_resolver, name, type) => ({
				Status: 0,
				TC: false,
				Question: [{ name, type }],
				Answer: [{ name, type: 5, TTL: 300, data: `${name}.` }],
			});
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						plan,
						signal(),
						loop,
					)
				).status,
			).toBe("unknown");
			const observe = vi.fn(query());
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						{ ...plan, proxied: true },
						signal(),
						observe,
					)
				).status,
			).toBe("unknown");
			expect(observe).not.toHaveBeenCalled();
		});
		it("subtracts HTTP response age from positive and negative DNS cache lifetimes", async () => {
			const base = query();
			const aged: PublicationQuery = async (...args) => ({
				...((await base(...args)) as Record<string, unknown>),
				__servingHttpAgeSeconds: 100,
			});
			const result = await observeServingPublication(
				host,
				["primary"],
				plan,
				signal(),
				aged,
			);
			expect(result.status).toBe("validated");
			expect(result.expiresAtMs - result.observedAtMs).toBe(200000);
		});
		it("rejects an alias path changed between CNAME and service-binding questions", async () => {
			const base = query({ alias: true });
			const changed: PublicationQuery = async (
				resolver,
				name,
				type,
				inputSignal,
			) =>
				name === host && type === 65
					? {
							...nodata(name, type),
							Answer: [
								{ name, type: 5, TTL: 300, data: "different.example.test." },
							],
						}
					: await base(resolver, name, type, inputSignal);
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						plan,
						signal(),
						changed,
					)
				).status,
			).toBe("unknown");
		});
		it("does not publish a validated snapshot across a backward clock step", async () => {
			const clock = vi
				.spyOn(Date, "now")
				.mockReturnValueOnce(1000)
				.mockReturnValue(500);
			try {
				expect(
					(
						await observeServingPublication(
							host,
							["primary"],
							plan,
							signal(),
							query(),
						)
					).status,
				).toBe("unknown");
			} finally {
				clock.mockRestore();
			}
		});
		it("binds planned changes and fails closed without a known publication plan", async () => {
			const first = await observeServingPublication(
				host,
				["primary"],
				plan,
				signal(),
				query(),
			);
			const changed = await observeServingPublication(
				host,
				["primary"],
				{ ...plan, digest: "next-revision" },
				signal(),
				query(),
			);
			expect(changed.digest).not.toBe(first.digest);
			expect(
				(
					await observeServingPublication(
						host,
						["primary"],
						{ ...plan, known: false },
						signal(),
						query(),
					)
				).status,
			).toBe("unknown");
		});
	});
}
registerPublicationTests();
