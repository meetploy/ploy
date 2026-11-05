import { createHash } from "node:crypto";
import { isIP } from "node:net";

import type { PublicationOperation } from "./serving-publication-attempt.js";

export type PublicationFamily = "ipv4" | "ipv6";
export interface PublicationSnapshot {
	status: "validated" | "unknown";
	families: PublicationFamily[];
	addresses: string[];
	aliases: string[];
	digest: string;
	observedAtMs: number;
	expiresAtMs: number;
	ipv6RetentionMs: number | null;
	reason: string | null;
}
export interface PlannedPublication {
	known: boolean;
	families: PublicationFamily[];
	aliasTargets: string[];
	proxied: boolean;
	digest: string;
	retentionMs: number;
}
export type PublicationQuery = (
	resolver: string,
	hostname: string,
	type: number,
	signal: AbortSignal,
	operation?: PublicationOperation,
) => Promise<unknown>;

const ENDPOINTS: Readonly<Record<string, string>> = {
	"8.8.8.8": "https://dns.google/resolve",
	"8.8.4.4": "https://dns.google/resolve",
	"1.1.1.1": "https://cloudflare-dns.com/dns-query",
	"1.0.0.1": "https://cloudflare-dns.com/dns-query",
};
const A = 1,
	CNAME = 5,
	SOA = 6,
	AAAA = 28,
	SVCB = 64,
	HTTPS = 65;

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function normalize(name: string): string {
	return name.toLowerCase().replace(/\.$/, "");
}
function unknownPublication(observedAtMs: number): PublicationSnapshot {
	return {
		status: "unknown",
		families: [],
		addresses: [],
		aliases: [],
		digest: "",
		observedAtMs,
		expiresAtMs: observedAtMs,
		ipv6RetentionMs: 0,
		reason: "PUBLICATION_UNKNOWN",
	};
}

/** Only already-used trusted recursive DNS providers; never fetch a customer-provided URL. */
export const queryPublicationDns: PublicationQuery = async (
	resolver,
	hostname,
	type,
	signal,
	operation,
) => {
	let response: Response | undefined;
	try {
		const endpoint = ENDPOINTS[resolver];
		if (!endpoint) {
			throw new Error("Unsupported trusted DNS resolver");
		}
		const url = new URL(endpoint);
		url.searchParams.set("name", hostname);
		url.searchParams.set("type", String(type));
		response = await fetch(url, {
			signal,
			redirect: "error",
			credentials: "omit",
			headers: { accept: "application/dns-json", "cache-control": "no-cache" },
			cache: "no-store",
		});
		if (!response.ok) {
			throw new Error("DNS metadata lookup failed");
		}
		const text = await readPublicationBody(response, operation);
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			operation?.uncertain();
			throw error;
		}
		// Capture positive facts before later metadata validation can reject this response.
		operation?.observeDns(parsed);
		if (!object(parsed)) {
			throw new Error("Invalid DNS metadata object");
		}
		const age = Number(response.headers.get("age") ?? "0");
		if (!Number.isSafeInteger(age) || age < 0) {
			throw new Error("Unknown DNS metadata HTTP age");
		}
		return { ...parsed, __servingHttpAgeSeconds: age };
	} finally {
		let closed = true;
		if (response?.body && !response.bodyUsed) {
			try {
				await response.body.cancel();
			} catch {
				closed = false;
			}
		}
		if (closed) {
			operation?.closed();
		}
	}
};

interface RecordData {
	name: string;
	type: number;
	ttl: number;
	data: string;
}
function records(value: unknown, ageSeconds: number = 0): RecordData[] {
	if (value === undefined) {
		return [];
	}
	if (!Array.isArray(value)) {
		throw new Error("Invalid DNS record metadata");
	}
	const result: RecordData[] = [];
	for (const item of value as unknown[]) {
		if (
			!object(item) ||
			typeof item.name !== "string" ||
			typeof item.type !== "number" ||
			typeof item.TTL !== "number" ||
			!Number.isSafeInteger(item.TTL) ||
			item.TTL <= ageSeconds ||
			item.TTL > 2147483647 ||
			typeof item.data !== "string"
		) {
			throw new Error("Incomplete DNS metadata");
		}
		result.push({
			name: normalize(item.name),
			type: item.type,
			ttl: item.TTL - ageSeconds,
			data: item.data,
		});
	}
	return result;
}
function decode(value: unknown, hostname: string, type: number) {
	if (
		!object(value) ||
		value.Status !== 0 ||
		value.TC !== false ||
		!Array.isArray(value.Question)
	) {
		throw new Error("DNS response is incomplete or unsuccessful");
	}
	const questions: unknown[] = value.Question;
	if (
		!questions.some(
			(item) =>
				object(item) &&
				item.type === type &&
				typeof item.name === "string" &&
				normalize(item.name) === hostname,
		)
	) {
		throw new Error("DNS question mismatch");
	}
	const age = value.__servingHttpAgeSeconds ?? 0;
	if (typeof age !== "number" || !Number.isSafeInteger(age) || age < 0) {
		throw new Error("Unknown DNS metadata age");
	}
	const answers = records(value.Answer, age);
	const authorities = records(value.Authority, age);
	const negativeTtls = authorities
		.filter(
			(item) =>
				item.type === SOA &&
				(hostname === item.name || hostname.endsWith(`.${item.name}`)),
		)
		.map((item) => {
			const minimum = Number(item.data.trim().split(/\s+/).at(-1));
			if (!Number.isSafeInteger(minimum) || minimum <= 0) {
				throw new Error("No authoritative NODATA TTL");
			}
			if (minimum <= age) {
				throw new Error("Expired DNS NODATA metadata");
			}
			return Math.min(item.ttl, minimum - age);
		});
	return {
		answers,
		negativeTtl: negativeTtls.length ? Math.min(...negativeTtls) : null,
	};
}

/** Complete A/AAAA/CNAME and HTTPS/SVCB absence, or UNKNOWN; lookup failures never mean IPv4-only. */
export async function observeServingPublication(
	hostname: string,
	resolvers: readonly string[],
	planned: PlannedPublication,
	signal: AbortSignal,
	query: PublicationQuery = queryPublicationDns,
): Promise<PublicationSnapshot> {
	const observedAtMs = Date.now();
	const original = normalize(hostname);
	if (
		!planned.known ||
		!planned.digest ||
		!Number.isSafeInteger(planned.retentionMs) ||
		planned.retentionMs < 0 ||
		(planned.families.includes("ipv6") && planned.retentionMs === 0) ||
		planned.proxied ||
		!resolvers.length ||
		original.includes("*") ||
		planned.families.some((family) => family !== "ipv4" && family !== "ipv6")
	) {
		return unknownPublication(observedAtMs);
	}
	try {
		const families = new Set<PublicationFamily>(planned.families);
		const addresses = new Set<string>();
		const aliases = new Set<string>();
		const descriptors: string[] = [];
		let minimumTtl = Number.POSITIVE_INFINITY;
		// Recursive residual TTLs cannot bound other client caches; no expiry proof is available.
		let ipv6RetentionMs: number | null = planned.families.includes("ipv6")
			? null
			: 0;
		const roots = [
			...new Set([original, ...planned.aliasTargets.map(normalize)]),
		];
		for (const resolver of new Set(resolvers)) {
			for (const root of roots) {
				let current = root;
				const seen = new Set<string>();
				let completed = false;
				const pathEdges = new Map<string, string>();
				const serviceEdges: Array<[string, string]> = [];
				for (let depth = 0; depth < 8; depth++) {
					if (seen.has(current) || signal.aborted) {
						throw new Error("Unresolved alias path");
					}
					seen.add(current);
					const response = decode(
						await query(resolver, current, CNAME, signal),
						current,
						CNAME,
					);
					const names = response.answers.filter(
						(item) => item.type === CNAME && item.name === current,
					);
					if (names.length > 1) {
						throw new Error("Ambiguous alias path");
					}
					const next = names[0] ? normalize(names[0].data) : null;
					for (const item of response.answers.filter(
						(item) => item.type === CNAME,
					)) {
						serviceEdges.push([item.name, normalize(item.data)]);
					}
					for (const type of [HTTPS, SVCB]) {
						const service = decode(
							await query(resolver, current, type, signal),
							current,
							type,
						);
						for (const item of service.answers.filter(
							(item) => item.type === CNAME,
						)) {
							serviceEdges.push([item.name, normalize(item.data)]);
						}
						if (
							service.answers.some(
								(item) => item.type === HTTPS || item.type === SVCB,
							)
						) {
							throw new Error(
								"Service binding requires an unimplemented route/hint analysis",
							);
						}
						const aliasOnly =
							next &&
							service.answers.some(
								(item) =>
									item.name === current &&
									item.type === CNAME &&
									normalize(item.data) === next,
							);
						if (!aliasOnly && service.negativeTtl === null) {
							throw new Error("Service-binding absence is unknown");
						}
						if (service.negativeTtl !== null) {
							minimumTtl = Math.min(minimumTtl, service.negativeTtl);
						}
					}
					if (next) {
						if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(next)) {
							throw new Error("Invalid alias target");
						}
						minimumTtl = Math.min(minimumTtl, names[0].ttl);
						aliases.add(next);
						pathEdges.set(current, next);
						descriptors.push(`${resolver}|${current}|CNAME|${next}`);
						current = next;
						continue;
					}
					if (response.negativeTtl === null) {
						throw new Error("Alias absence is unknown");
					}
					minimumTtl = Math.min(minimumTtl, response.negativeTtl);
					for (const type of [A, AAAA]) {
						const data = decode(
							await query(resolver, current, type, signal),
							current,
							type,
						);
						if (data.answers.some((item) => item.type === CNAME)) {
							throw new Error("Alias changed during observation");
						}
						const relevant = data.answers.filter(
							(item) => item.type === type && item.name === current,
						);
						if (!relevant.length && data.negativeTtl === null) {
							throw new Error("Address-family absence is unknown");
						}
						if (data.negativeTtl !== null) {
							minimumTtl = Math.min(minimumTtl, data.negativeTtl);
						}
						for (const item of relevant) {
							if (isIP(item.data) !== (type === A ? 4 : 6)) {
								throw new Error("Invalid address metadata");
							}
							minimumTtl = Math.min(minimumTtl, item.ttl);
							families.add(type === A ? "ipv4" : "ipv6");
							if (type === AAAA) {
								ipv6RetentionMs = null;
							}
							if (root === original) {
								addresses.add(item.data.toLowerCase());
							}
							descriptors.push(
								`${resolver}|${current}|${type}|${item.data.toLowerCase()}`,
							);
						}
					}
					completed = true;
					break;
				}
				if (
					!completed ||
					serviceEdges.some(
						([owner, target]) => pathEdges.get(owner) !== target,
					)
				) {
					throw new Error(
						"Alias path is incomplete or changed between record queries",
					);
				}
			}
		}
		if (
			Date.now() < observedAtMs ||
			Date.now() >= observedAtMs + minimumTtl * 1000 ||
			!addresses.size ||
			!families.size ||
			!Number.isFinite(minimumTtl) ||
			minimumTtl <= 0
		) {
			return unknownPublication(observedAtMs);
		}
		const digest = createHash("sha256")
			.update(
				JSON.stringify({
					planned: planned.digest,
					families: [...families].sort(),
					records: descriptors.sort(),
				}),
			)
			.digest("hex");
		return {
			status: "validated",
			families: [...families].sort(),
			addresses: [...addresses].sort(),
			aliases: [...aliases].sort(),
			digest,
			observedAtMs,
			expiresAtMs: observedAtMs + minimumTtl * 1000,
			ipv6RetentionMs,
			reason: null,
		};
	} catch {
		return unknownPublication(observedAtMs);
	}
}
async function readPublicationBody(
	response: Response,
	operation?: PublicationOperation,
): Promise<string> {
	if (!response.body) {
		return "";
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	let terminal = false;
	try {
		while (true) {
			const { done, value } = await reader
				.read()
				.catch(async (error: unknown) => {
					// An errored readable's cancel() rethrows its terminal error; wait for actual closure instead.
					await reader.closed.catch(() => undefined);
					terminal = true;
					throw error;
				});
			if (done) {
				terminal = true;
				return Buffer.concat(chunks, bytes).toString("utf8");
			}
			if (!(value instanceof Uint8Array)) {
				operation?.uncertain();
				throw new Error("Invalid DNS metadata stream chunk");
			}
			bytes += value.byteLength;
			if (bytes > 65536) {
				throw new Error("DNS metadata exceeds bounded response size");
			}
			chunks.push(value);
		}
	} catch (error) {
		// A closed transport with partial payload is not a proven no-facts failure.
		if (bytes > 0) {
			operation?.uncertain();
		}
		throw error;
	} finally {
		if (!terminal) {
			try {
				await reader.cancel();
			} catch {
				operation?.uncertain();
			}
		}
		reader.releaseLock();
	}
}
