import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { connect, createServer } from "node:tls";

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { redisClient } from "@meetploy/cache";
import { db, EdgeCertificateState, eq, tables } from "@meetploy/db";

import { PRIMARY_MAP_ENTRY_ID, edgeResourceId } from "./certificate.js";
import { ServingEvidenceStore } from "./serving-evidence.js";
import { servingIpv6InterlockKey } from "./serving-family-interlock.js";
import { readPlannedServingPublication } from "./serving-planned-publication.js";
import { probeServingRound } from "./serving-probe.js";
import {
	createServingVerifier,
	servingIpv6HistoryKey,
} from "./serving-runtime.js";
import { hasOpenssl, selfSignedCertificate } from "./test-certificates.js";
import { testPolicy } from "./test-serving.js";

import type { EdgeTlsConfig } from "./config.js";
import type { EdgeTlsGcp, MapEntry } from "./gcp.js";
import type { ServingPromotionTransaction } from "./serving-promotion.js";
import type { PublicationQuery } from "./serving-publication.js";
import type {
	ServingRuntimeDependencies,
	ServingVerificationContext,
	ServingVerifier,
} from "./serving-runtime.js";
import type { TestCertificate } from "./test-certificates.js";

const policy = {
	...testPolicy,
	roundBudgetMs: 3000,
	maximumGapMs: 60000,
	maximumReceiptAgeMs: 1500,
	claimTtlMs: 10000,
	evidenceTtlMs: 90000,
};
let context: ServingVerificationContext;
let certificate: TestCertificate;
let config: EdgeTlsConfig;
const markers = new Set<string>();

const query: PublicationQuery = async (_resolver, name, type) =>
	type === 1
		? {
				Status: 0,
				TC: false,
				Question: [{ name, type }],
				Answer: [{ name, type, TTL: 300, data: "127.0.0.1" }],
			}
		: {
				Status: 0,
				TC: false,
				Question: [{ name, type }],
				Authority: [
					{
						name: "example.test",
						type: 6,
						TTL: 300,
						data: "ns.example.test. hostmaster.example.test. 1 60 60 300 300",
					},
				],
			};

function fakeGcp(generation = "1"): EdgeTlsGcp {
	return {
		listObjects: async () => [
			{
				name: context.storageKey,
				generation,
				updated: new Date().toISOString(),
			},
		],
		listMapEntries: async () => [
			{
				id: context.certificateResource,
				managed: true,
				hostname: context.hostname,
				certificateIds: [context.certificateResource],
				state: "ACTIVE",
				createdAt: new Date(),
			},
		],
		listCertificates: async () => [],
		downloadObject: vi.fn(),
		createCertificate: vi.fn(),
		updateCertificate: vi.fn(),
		deleteCertificate: vi.fn(),
		createMapEntry: vi.fn(),
		deleteMapEntry: vi.fn(),
	};
}

async function withVerifier(
	run: (verify: ServingVerifier) => Promise<void>,
	overrides: ServingRuntimeDependencies = {},
	gcp = fakeGcp(),
) {
	const server = createServer(
		{ key: certificate.privateKey, cert: certificate.chain },
		(socket) => socket.end(),
	);
	server.on("tlsClientError", () => {});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Expected local TLS listener");
	}
	const verify = createServingVerifier(config, gcp, {
		redis: redisClient,
		query,
		readPlan: async () => ({
			known: true,
			families: ["ipv4"],
			aliasTargets: [],
			proxied: false,
			digest: "synthetic-plan",
			retentionMs: 300000,
		}),
		probe: async (identity, inputPolicy, _socket, claim) =>
			await probeServingRound(
				identity,
				inputPolicy,
				(options) =>
					connect({ ...options, port: address.port, ca: certificate.chain }),
				claim,
			),
		...overrides,
	});
	try {
		await run(verify);
	} finally {
		await new Promise<void>((resolve, reject) =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	}
}

function registerRuntimeTests() {
	beforeAll(() => {
		const url = process.env.DATABASE_URL;
		if (
			!url ||
			!["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
		) {
			throw new Error("Explicit loopback test DATABASE_URL required");
		}
		expect(["127.0.0.1", "localhost"]).toContain(redisClient.options.host);
		expect(hasOpenssl()).toBe(true);
	});
	beforeEach(async () => {
		const hostname = `runtime-${randomUUID()}.example.test`;
		certificate = selfSignedCertificate([hostname]);
		context = {
			hostname,
			bindingId: randomUUID(),
			certificateResource: "synthetic-certificate",
			storageKey: "synthetic.crt",
			storageGeneration: "1",
			expectedLeafSha256: new X509Certificate(certificate.chain).fingerprint256,
			mapActive: true,
			resetEvidence: false,
		};
		config = {
			gcpProject: "synthetic",
			certificateMap: "synthetic",
			storageBucket: "synthetic",
			storagePrefix: "caddy",
			issuerHost: "127.0.0.1",
			issuerPort: 443,
			platformDomain: "platform.example.test",
			cnameTargets: [],
			edgeIps: new Set(["127.0.0.1"]),
			dnsResolvers: ["synthetic-resolver"],
			maxUploadsPerRun: 60,
			removalGraceMs: 600000,
			certificateQuota: 1000,
			servingProfile: {
				gatewayAddresses: ["127.0.0.1"],
				plannedFamilies: ["ipv4"],
				policy,
			},
		};
		await db.insert(tables.edgeCertificate).values({
			hostname: context.hostname,
			state: EdgeCertificateState.ISSUING,
			storageKey: context.storageKey,
			storageGeneration: context.storageGeneration,
			fingerprintSha256: context.expectedLeafSha256,
		});
	});
	afterEach(async () => {
		await db
			.delete(tables.edgeCertificate)
			.where(eq(tables.edgeCertificate.hostname, context.hostname));
		await redisClient.del(
			new ServingEvidenceStore(redisClient, policy).key(context),
			servingIpv6HistoryKey(context.hostname),
		);
		for (const key of [
			servingIpv6InterlockKey(context.hostname),
			`${servingIpv6InterlockKey(context.hostname)}:uncertain`,
		]) {
			await db.delete(tables.lock).where(eq(tables.lock.key, key));
		}
		for (const marker of markers) {
			await db.delete(tables.lock).where(eq(tables.lock.key, marker));
		}
		markers.clear();
	});
	describe("configured native serving verifier integration", () => {
		it.each([
			"dns-timeout",
			"plan-read",
			"dns-timeout-after-passes",
			"empty-body-timeout",
		])(
			"retries a closed no-facts %s without weakening publication proof",
			async (failure) => {
				config.dnsResolvers = ["8.8.8.8"];
				let fail =
					failure === "dns-timeout" || failure === "empty-body-timeout";
				vi.stubGlobal(
					"fetch",
					vi.fn(async (input: string | URL | Request) => {
						if (fail) {
							fail = false;
							if (failure === "empty-body-timeout") {
								return new Response(
									new ReadableStream({
										start(controller) {
											controller.error(
												new DOMException(
													"Synthetic empty-body timeout",
													"TimeoutError",
												),
											);
										},
									}),
								);
							}
							throw new DOMException("Synthetic DNS timeout", "TimeoutError");
						}
						const url = new URL(
							input instanceof Request ? input.url : input.toString(),
						);
						const answer = await query(
							"8.8.8.8",
							url.searchParams.get("name")!,
							Number(url.searchParams.get("type")),
							new AbortController().signal,
						);
						return new Response(JSON.stringify(answer), {
							headers: { "content-type": "application/dns-json" },
						});
					}),
				);
				if (failure === "plan-read") {
					vi.spyOn(
						db.query.organizationDomain,
						"findMany",
					).mockRejectedValueOnce(new Error("Synthetic plan-read failure"));
				}
				try {
					await withVerifier(
						async (verify) => {
							const promote = vi.fn(async () => true);
							if (failure === "dns-timeout-after-passes") {
								for (let round = 0; round < 2; round++) {
									expect((await verify(context, promote)).ready).toBe(false);
									await setTimeout(60);
								}
								fail = true;
							}
							expect((await verify(context, promote)).ready).toBe(false);
							expect(promote).not.toHaveBeenCalled();
							for (let round = 0; round < 3; round++) {
								expect((await verify(context, promote)).ready).toBe(
									round === 2,
								);
								await setTimeout(60);
							}
							expect(promote).toHaveBeenCalledTimes(1);
							expect(
								await db.query.lock.findFirst({
									where: {
										key: {
											eq: `${servingIpv6InterlockKey(context.hostname)}:uncertain`,
										},
									},
								}),
							).toBeUndefined();
						},
						{ query: undefined, readPlan: readPlannedServingPublication },
					);
				} finally {
					vi.unstubAllGlobals();
				}
			},
		);
		it.each(["missing", "wrong-certificate", "inactive", "correct"])(
			"requires active owned PRIMARY for platform wildcard: %s",
			async (primary) => {
				const previous = context.hostname;
				config.platformDomain = `p-${randomUUID().slice(0, 8)}.example.test`;
				context.hostname = `*.${config.platformDomain}`;
				certificate = selfSignedCertificate([context.hostname]);
				context.expectedLeafSha256 = new X509Certificate(
					certificate.chain,
				).fingerprint256;
				config.servingProfile!.wildcardServername = `trusted.${config.platformDomain}`;
				await db
					.update(tables.edgeCertificate)
					.set({
						hostname: context.hostname,
						fingerprintSha256: context.expectedLeafSha256,
					})
					.where(eq(tables.edgeCertificate.hostname, previous));
				const gcp = fakeGcp();
				const list = gcp.listMapEntries;
				const primaryEntry: MapEntry = {
					id: PRIMARY_MAP_ENTRY_ID,
					managed: true,
					hostname: null,
					certificateIds: [
						primary === "wrong-certificate"
							? "other-certificate"
							: context.certificateResource,
					],
					state: primary === "inactive" ? "PENDING" : "ACTIVE",
					createdAt: new Date(),
				};
				gcp.listMapEntries = async () => [
					...(await list()),
					...(primary === "missing" ? [] : [primaryEntry]),
				];
				const promote = vi.fn(async () => true);
				await withVerifier(
					async (verify) => {
						for (let round = 0; round < 3; round++) {
							await verify(context, promote);
							await setTimeout(60);
						}
					},
					{},
					gcp,
				);
				expect(promote).toHaveBeenCalledTimes(primary === "correct" ? 1 : 0);
			},
		);
		it("promotes only after real fresh TLS, shared observed stability and a protected transaction", async () => {
			await withVerifier(async (verify) => {
				const marker = `runtime-marker:${randomUUID()}`;
				markers.add(marker);
				const promote = vi.fn(
					async (transaction: ServingPromotionTransaction) => {
						await transaction
							.insert(tables.lock)
							.values({ key: marker, owner: "synthetic-ready" });
						await transaction
							.update(tables.edgeCertificate)
							.set({ lastError: null })
							.where(eq(tables.edgeCertificate.hostname, context.hostname));
						return true;
					},
				);
				expect((await verify(context, promote)).ready).toBe(false);
				expect((await verify(context, promote)).ready).toBe(false);
				expect(promote).not.toHaveBeenCalled();
				await setTimeout(60);
				expect((await verify(context, promote)).ready).toBe(true);
				expect(
					await db.query.lock.findFirst({ where: { key: { eq: marker } } }),
				).toBeDefined();
			});
		});
		it("cannot choose an IPv4 subset while any resolver advertises IPv6", async () => {
			const withV6: PublicationQuery = async (resolver, name, type, signal) =>
				type === 28
					? {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [{ name, type, TTL: 300, data: "2001:db8::1" }],
						}
					: await query(resolver, name, type, signal);
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					expect((await verify(context, promote)).ready).toBe(false);
					expect(promote).not.toHaveBeenCalled();
				},
				{ query: withV6 },
			);
		});
		it("retains a cached/transition IPv6 obligation without deleting records", async () => {
			await redisClient.set(
				servingIpv6HistoryKey(context.hostname),
				"1",
				"PX",
				300000,
			);
			await withVerifier(async (verify) => {
				const promote = vi.fn(async () => true);
				expect((await verify(context, promote)).ready).toBe(false);
				expect(promote).not.toHaveBeenCalled();
			});
		});
		it("fails closed on resolver failure rather than advertising IPv4 readiness", async () => {
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					expect((await verify(context, promote)).reset).toBe(true);
					expect(promote).not.toHaveBeenCalled();
				},
				{
					query: async () => {
						throw new Error("synthetic DNS timeout");
					},
				},
			);
		});
		it("does not shorten a previously observed IPv6 cache horizon", async () => {
			const history = servingIpv6HistoryKey(context.hostname);
			await redisClient.set(history, "1", "PX", 300000);
			const shortV6: PublicationQuery = async (resolver, name, type, signal) =>
				type === 28
					? {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [{ name, type, TTL: 60, data: "2001:db8::1" }],
						}
					: await query(resolver, name, type, signal);
			await withVerifier(
				async (verify) => {
					await verify(context, async () => true);
				},
				{ query: shortV6 },
			);
			expect(await redisClient.pttl(history)).toBe(-1);
		});
		it("keeps externally observed IPv6 after its residual TTL expires", async () => {
			config.edgeIps.add("2001:db8::1");
			let advertiseV6 = true;
			const residual: PublicationQuery = async (
				resolver,
				name,
				type,
				signal,
			) =>
				advertiseV6 && type === 28
					? {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [{ name, type, TTL: 1, data: "2001:db8::1" }],
						}
					: await query(resolver, name, type, signal);
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					await verify(context, promote);
					advertiseV6 = false;
					await setTimeout(1100);
					for (let round = 0; round < 3; round++) {
						expect((await verify(context, promote)).ready).toBe(false);
						await setTimeout(60);
					}
					expect(
						await redisClient.pttl(servingIpv6HistoryKey(context.hostname)),
					).toBe(-1);
					expect(promote).not.toHaveBeenCalled();
				},
				{ query: residual },
			);
		});
		it.each([
			"later-resolver",
			"malformed-metadata",
			"service-hint",
			"planned",
		])(
			"retains IPv6 facts from an incomplete publication: %s",
			async (failure) => {
				config.edgeIps.add("2001:db8::1");
				config.dnsResolvers = ["first", "later"];
				let incomplete = true;
				const partial: PublicationQuery = async (
					resolver,
					name,
					type,
					signal,
				) => {
					if (
						incomplete &&
						(failure === "planned" ||
							(failure === "later-resolver" && resolver === "later"))
					) {
						throw new Error("synthetic DNS failure");
					}
					if (incomplete && failure === "service-hint" && type === 65) {
						return {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [
								{ name, type, TTL: 300, data: "1 . ipv6hint=2001:db8::1" },
							],
						};
					}
					if (incomplete && type === 28) {
						return {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [{ name, type, TTL: 300, data: "2001:db8::1" }],
							...(failure === "malformed-metadata"
								? { Authority: "invalid" }
								: {}),
						};
					}
					return await query(resolver, name, type, signal);
				};
				await withVerifier(
					async (verify) => {
						const promote = vi.fn(async () => true);
						expect((await verify(context, promote)).ready).toBe(false);
						incomplete = false;
						expect(
							await redisClient.pttl(servingIpv6HistoryKey(context.hostname)),
						).toBe(-1);
						for (let round = 0; round < 3; round++) {
							expect((await verify(context, promote)).ready).toBe(false);
							await setTimeout(60);
						}
						expect(promote).not.toHaveBeenCalled();
					},
					{
						query: partial,
						readPlan: async () => ({
							known: true,
							families:
								incomplete && failure === "planned"
									? ["ipv4", "ipv6"]
									: ["ipv4"],
							aliasTargets: [],
							proxied: false,
							digest: "partial-plan",
							retentionMs: 300000,
						}),
					},
				);
			},
		);
		it.each(["expired-lease", "redis-failure"])(
			"retains received IPv6 despite %s and lost Redis history",
			async (failure) => {
				config.edgeIps.add("2001:db8::1");
				let first = true;
				const interrupted: PublicationQuery = async (
					resolver,
					name,
					type,
					signal,
				) => {
					if (first && type === 28) {
						first = false;
						if (failure === "expired-lease") {
							await db
								.update(tables.lock)
								.set({ updatedAt: new Date(0) })
								.where(
									eq(
										tables.lock.key,
										`worker:edge-tls-serving:${edgeResourceId(context.hostname)}:lock`,
									),
								);
						} else {
							vi.spyOn(redisClient, "eval").mockRejectedValueOnce(
								new Error("synthetic Redis mutation failure"),
							);
						}
						return {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [{ name, type, TTL: 300, data: "2001:db8::1" }],
						};
					}
					return await query(resolver, name, type, signal);
				};
				await withVerifier(
					async (verify) => {
						const promote = vi.fn(async () => true);
						expect((await verify(context, promote)).ready).toBe(false);
						vi.restoreAllMocks();
						await redisClient.del(servingIpv6HistoryKey(context.hostname));
						for (let round = 0; round < 3; round++) {
							expect((await verify(context, promote)).ready).toBe(false);
							await setTimeout(60);
						}
						expect(promote).not.toHaveBeenCalled();
					},
					{ query: interrupted },
				);
			},
		);
		it("never lets a new closed A-only owner erase an old pending or late AAAA observation", async () => {
			config.edgeIps.add("2001:db8::1");
			let signalStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				signalStarted = resolve;
			});
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let first = true;
			const late: PublicationQuery = async (resolver, name, type, signal) => {
				if (first && type === 28) {
					first = false;
					signalStarted();
					await held;
					return {
						Status: 0,
						TC: false,
						Question: [{ name, type }],
						Answer: [{ name, type, TTL: 300, data: "2001:db8::1" }],
					};
				}
				return await query(resolver, name, type, signal);
			};
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					const old = verify(context, promote);
					await started;
					const key = `${servingIpv6InterlockKey(context.hostname)}:uncertain`;
					const original = await db.query.lock.findFirst({
						where: { key: { eq: key } },
					});
					try {
						await db
							.update(tables.lock)
							.set({ updatedAt: new Date(0) })
							.where(
								eq(
									tables.lock.key,
									`worker:edge-tls-serving:${edgeResourceId(context.hostname)}:lock`,
								),
							);
						expect((await verify(context, promote)).ready).toBe(false);
						expect(
							(await db.query.lock.findFirst({ where: { key: { eq: key } } }))
								?.owner,
						).toBe(original?.owner);
					} finally {
						release();
					}
					expect((await old).ready).toBe(false);
					await redisClient.del(servingIpv6HistoryKey(context.hostname));
					for (let round = 0; round < 3; round++) {
						expect((await verify(context, promote)).ready).toBe(false);
						await setTimeout(60);
					}
					expect(
						(await db.query.lock.findFirst({ where: { key: { eq: key } } }))
							?.owner,
					).toBe(original?.owner);
					expect(promote).not.toHaveBeenCalled();
				},
				{ query: late },
			);
		});
		it("retains positive IPv6 when a later query fails closed and Redis history is lost", async () => {
			config.edgeIps.add("2001:db8::1");
			config.dnsResolvers = ["first", "later"];
			let incomplete = true;
			const partial: PublicationQuery = async (
				resolver,
				name,
				type,
				signal,
				operation,
			) => {
				if (incomplete && resolver === "later") {
					operation?.closed();
					throw new Error("Synthetic settled query failure");
				}
				if (incomplete && type === 28) {
					return {
						Status: 0,
						TC: false,
						Question: [{ name, type }],
						Answer: [{ name, type, TTL: 300, data: "2001:db8::1" }],
					};
				}
				return await query(resolver, name, type, signal);
			};
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					expect((await verify(context, promote)).ready).toBe(false);
					expect(
						await db.query.lock.findFirst({
							where: { key: { eq: servingIpv6InterlockKey(context.hostname) } },
						}),
					).toBeDefined();
					incomplete = false;
					await redisClient.del(servingIpv6HistoryKey(context.hostname));
					for (let round = 0; round < 3; round++) {
						expect((await verify(context, promote)).ready).toBe(false);
						await setTimeout(60);
					}
					expect(promote).not.toHaveBeenCalled();
				},
				{ query: partial },
			);
		});
		it("recovers from uncertain cache resets without inheriting a pre-failure pass chain", async () => {
			let failDns = false;
			let failReset = false;
			const guardedQuery: PublicationQuery = async (
				resolver,
				name,
				type,
				signal,
			) => {
				if (failDns) {
					throw new Error("synthetic metadata timeout");
				}
				return await query(resolver, name, type, signal);
			};
			const cachePort = {
				eval: async (
					script: string,
					keyCount: number,
					...args: (string | number)[]
				) => {
					if (failReset && args[1] === "invalidate") {
						throw new Error("synthetic Redis uncertainty");
					}
					return await redisClient.eval(script, keyCount, ...args);
				},
			};
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					await verify(context, promote);
					await verify(context, promote);
					failDns = true;
					failReset = true;
					expect((await verify(context, promote)).ready).toBe(false);
					failDns = false;
					failReset = false;
					await setTimeout(60);
					expect((await verify(context, promote)).ready).toBe(false);
					expect(promote).not.toHaveBeenCalled();
				},
				{ query: guardedQuery, redis: cachePort },
			);
		});
		it("rechecks the source generation before committing a ready receipt", async () => {
			await withVerifier(
				async (verify) => {
					const promote = vi.fn(async () => true);
					await verify(context, promote);
					await verify(context, promote);
					await setTimeout(60);
					expect((await verify(context, promote)).ready).toBe(false);
					expect(promote).not.toHaveBeenCalled();
				},
				{},
				fakeGcp("2"),
			);
		});
	});
}
registerRuntimeTests();
