import { Resolver } from "node:dns/promises";

import {
	and,
	db,
	EdgeCertificateState,
	eq,
	ne,
	tables,
	sql,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { forEachWithConcurrency } from "./concurrency.js";
import { getEdgeTlsConfig } from "./config.js";

import type { EdgeTlsConfig } from "./config.js";

const MAX_CNAME_DEPTH = 8;
const BATCH_SIZE = 200;
const CONCURRENCY = 10;
const RECHECK_POINTED_MS = 6 * 60 * 60 * 1000;
const BACKOFF_BASE_MS = 60 * 1000;
const BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;

export interface DnsObservation {
	/** CNAME targets followed from the hostname, in order. */
	cnameChain: string[];
	addresses: string[];
}

export interface DnsVerdict {
	pointsToEdge: boolean;
	detail: string;
}

function normalizeName(name: string): string {
	return name.toLowerCase().replace(/\.$/, "");
}

/**
 * A hostname points at the edge when its CNAME chain reaches an edge target,
 * or when every address it resolves to belongs to an edge (apex A records and
 * flattened CNAMEs).
 */
export function evaluateEdgeDns(
	observation: DnsObservation,
	config: Pick<EdgeTlsConfig, "cnameTargets" | "edgeIps">,
): DnsVerdict {
	const target = observation.cnameChain.find((name) =>
		config.cnameTargets.includes(name),
	);
	if (target) {
		return { pointsToEdge: true, detail: `CNAME to ${target}` };
	}

	if (observation.addresses.length === 0) {
		return { pointsToEdge: false, detail: "No A, AAAA or CNAME record found" };
	}

	const foreign = observation.addresses.filter(
		(address) => !config.edgeIps.has(address.toLowerCase()),
	);
	if (foreign.length === 0) {
		return { pointsToEdge: true, detail: "Address records point at Ploy" };
	}

	return {
		pointsToEdge: false,
		detail: `Resolves to ${foreign.join(", ")}, not to Ploy`,
	};
}

async function settle<T>(promise: Promise<T>, fallback: T): Promise<T> {
	try {
		return await promise;
	} catch {
		return fallback;
	}
}

export async function observeDns(
	resolver: Resolver,
	hostname: string,
): Promise<DnsObservation> {
	const cnameChain: string[] = [];
	let name = hostname;

	for (let depth = 0; depth < MAX_CNAME_DEPTH; depth++) {
		const [next] = await settle(resolver.resolveCname(name), []);
		if (!next) {
			break;
		}
		name = normalizeName(next);
		cnameChain.push(name);
	}

	const [ipv4, ipv6] = await Promise.all([
		settle(resolver.resolve4(hostname), []),
		settle(resolver.resolve6(hostname), []),
	]);

	return { cnameChain, addresses: [...ipv4, ...ipv6] };
}

/** Re-checks the DNS of hostnames whose next check is due. */
export async function runEdgeDnsCheck(
	config: EdgeTlsConfig = getEdgeTlsConfig(),
	now: Date = new Date(),
): Promise<void> {
	const due = await db.query.edgeCertificate.findMany({
		where: { nextDnsCheckAt: { lte: now } },
		orderBy: { nextDnsCheckAt: "asc" },
		limit: BATCH_SIZE,
	});

	if (due.length === 0) {
		return;
	}

	const resolver = new Resolver({ timeout: 5000, tries: 2 });
	resolver.setServers(config.dnsResolvers);

	let pointed = 0;

	await forEachWithConcurrency(due, CONCURRENCY, async (row) => {
		const verdict = evaluateEdgeDns(
			await observeDns(resolver, row.hostname),
			config,
		);

		if (verdict.pointsToEdge) {
			pointed++;
			await db
				.update(tables.edgeCertificate)
				.set({
					dnsPointsToEdge: true,
					dnsCheckedAt: now,
					dnsFailures: 0,
					lastError: sql`case when left(${tables.edgeCertificate.lastError}, 8) = 'SERVING_' then ${tables.edgeCertificate.lastError} else null end`,
					nextDnsCheckAt: new Date(now.getTime() + RECHECK_POINTED_MS),
				})
				.where(eq(tables.edgeCertificate.id, row.id));
			// Issuance retries start over once DNS is (still) correct. The sync job
			// may have marked the row synced since it was read, so the condition
			// lives in the statement rather than on the stale row.
			await db
				.update(tables.edgeCertificate)
				.set({ state: EdgeCertificateState.ISSUING })
				.where(
					and(
						eq(tables.edgeCertificate.id, row.id),
						ne(tables.edgeCertificate.state, EdgeCertificateState.SYNCED),
					),
				);
			return;
		}

		const failures = row.dnsFailures + 1;
		const backoff = Math.min(
			BACKOFF_MAX_MS,
			BACKOFF_BASE_MS * 2 ** Math.min(failures, 16),
		);
		await db
			.update(tables.edgeCertificate)
			.set({
				dnsPointsToEdge: false,
				dnsCheckedAt: now,
				dnsFailures: failures,
				nextDnsCheckAt: new Date(now.getTime() + backoff),
				// A synced certificate stays served until it is removed, but Caddy
				// cannot renew it while DNS points elsewhere.
				state:
					row.state === EdgeCertificateState.SYNCED
						? EdgeCertificateState.SYNCED
						: EdgeCertificateState.WAITING_DNS,
				lastError: sql`case when left(${tables.edgeCertificate.lastError}, 8) = 'SERVING_' then ${tables.edgeCertificate.lastError} else ${verdict.detail} end`,
			})
			.where(eq(tables.edgeCertificate.id, row.id));
	});

	logger.info("Edge DNS check finished", {
		checked: due.length,
		pointed,
	});
}
