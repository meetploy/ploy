import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { db, eq, tables, EdgeCertificateState } from "@meetploy/db";

import { loadEdgeTlsConfig } from "./config.js";
import { runEdgeDnsCheck } from "./dns-check.js";

const dns = vi.hoisted(() => ({
	addresses: ["192.0.2.1"],
	beforeResolve: async () => {},
}));
vi.mock("node:dns/promises", () => ({
	Resolver: class {
		setServers() {}
		async resolveCname() {
			await dns.beforeResolve();
			return [];
		}
		async resolve4() {
			return dns.addresses;
		}
		async resolve6() {
			return [];
		}
	},
}));

const hosts: string[] = [];
beforeAll(() => {
	const url = process.env.DATABASE_URL;
	if (
		!url ||
		!["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
	) {
		throw new Error("Explicit loopback test DATABASE_URL required");
	}
});
afterEach(async () => {
	for (const hostname of hosts.splice(0)) {
		await db
			.delete(tables.edgeCertificate)
			.where(eq(tables.edgeCertificate.hostname, hostname));
	}
	dns.beforeResolve = async () => {};
});

describe("DNS writer serving-proof fencing", () => {
	it.each([true, false])(
		"preserves a concurrently installed serving marker, pointed=%s",
		async (pointed) => {
			const hostname = `dns-marker-${randomUUID()}.example.test`;
			hosts.push(hostname);
			await db.insert(tables.edgeCertificate).values({
				hostname,
				state: EdgeCertificateState.ISSUING,
				lastError: null,
				nextDnsCheckAt: new Date(0),
			});
			dns.addresses = [pointed ? "192.0.2.1" : "192.0.2.2"];
			dns.beforeResolve = async () => {
				await db
					.update(tables.edgeCertificate)
					.set({ lastError: "SERVING_PROOF_ROUND_INCOMPLETE" })
					.where(eq(tables.edgeCertificate.hostname, hostname));
			};
			await runEdgeDnsCheck({
				...testConfig({}),
				edgeIps: new Set(["192.0.2.1"]),
				cnameTargets: [],
			});
			const row = await db.query.edgeCertificate.findFirst({
				where: { hostname: { eq: hostname } },
			});
			expect(row?.lastError).toBe("SERVING_PROOF_ROUND_INCOMPLETE");
			expect(row?.dnsPointsToEdge).toBe(pointed);
		},
	);
});
function testConfig(_env: NodeJS.ProcessEnv) {
	return loadEdgeTlsConfig({
		PLOY_EDGE_IPS: "192.0.2.1",
		GOOGLE_CLOUD_PROJECT: "synthetic",
		PLOY_EDGE_TLS_STORAGE_BUCKET: "synthetic",
	});
}
