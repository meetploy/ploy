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

import { invalidateSWRCache, redisClient } from "@meetploy/cache";
import {
	db,
	EdgeCertificateState,
	eq,
	inArray,
	listEdgeHostnames,
	ProjectKind,
	tables,
} from "@meetploy/db";

import { edgeResourceId } from "./certificate.js";
import { ServingEvidenceStore } from "./serving-evidence.js";
import { probeServingRound } from "./serving-probe.js";
import {
	createServingVerifier,
	servingIpv6HistoryKey,
} from "./serving-runtime.js";
import { runEdgeCertificateSync } from "./sync.js";
import { selfSignedCertificate } from "./test-certificates.js";
import { testPolicy } from "./test-serving.js";

import type { EdgeTlsConfig } from "./config.js";
import type { EdgeTlsGcp } from "./gcp.js";
import type { PublicationQuery } from "./serving-publication.js";
import type { ServingVerifier } from "./serving-runtime.js";
import type * as MeetployCache from "@meetploy/cache";
import type * as MeetployDb from "@meetploy/db";

vi.mock("@meetploy/db", async (importOriginal) => ({
	...(await importOriginal<typeof MeetployDb>()),
	listEdgeHostnames: vi.fn(),
}));
vi.mock("@meetploy/cache", async (importOriginal) => ({
	...(await importOriginal<typeof MeetployCache>()),
	invalidateSWRCache: vi.fn(),
}));

let hostname: string;
let orgId: string;
let projectId: string;
let domainId: string;
let config: EdgeTlsConfig;
let gcp: EdgeTlsGcp;

// State/transaction oracle only: native strict proof and shared evidence have separate integration tests.
const stableProofFixture: ServingVerifier = async (context, promote) => {
	if (!context.mapActive) {
		return { ready: false, reset: false };
	}
	const ready = await db.transaction(async (transaction) => {
		await transaction
			.update(tables.edgeCertificate)
			.set({ lastError: "SERVING_PROOF_ROUND_INCOMPLETE" })
			.where(eq(tables.edgeCertificate.hostname, context.hostname));
		return await promote(transaction);
	});
	return { ready, reset: false };
};

function registerSyncServingTests() {
	beforeAll(() => {
		if (
			!process.env.DATABASE_URL ||
			!["127.0.0.1", "localhost", "[::1]"].includes(
				new URL(process.env.DATABASE_URL).hostname,
			)
		) {
			throw new Error("Explicit loopback test database required");
		}
	});
	beforeEach(async () => {
		vi.mocked(invalidateSWRCache).mockReset();
		const id = randomUUID();
		hostname = `legacy-${id}.example.test`;
		orgId = `org-${id}`;
		projectId = `project-${id}`;
		await db
			.insert(tables.organization)
			.values({ id: orgId, name: "Synthetic readiness organization" });
		await db.insert(tables.project).values({
			id: projectId,
			organizationId: orgId,
			name: "Synthetic readiness project",
			kind: ProjectKind.DYNAMIC,
			deploymentUrl: projectId,
		});
		const [domain] = await db
			.insert(tables.customDomain)
			.values({ projectId, domain: hostname, branch: "main", verified: false })
			.returning();
		domainId = domain.id;
		config = {
			gcpProject: "synthetic",
			certificateMap: "synthetic",
			storageBucket: "synthetic",
			storagePrefix: "caddy",
			issuerHost: "127.0.0.1",
			issuerPort: 443,
			platformDomain: `platform-${id}.example.test`,
			cnameTargets: [],
			edgeIps: new Set(["192.0.2.1"]),
			dnsResolvers: ["127.0.0.1"],
			maxUploadsPerRun: 60,
			removalGraceMs: 600000,
			certificateQuota: 1000,
		};
		await db.insert(tables.edgeCertificate).values({
			hostname,
			state: EdgeCertificateState.SYNCED,
			storageKey: `caddy/certificates/synthetic/${hostname}/${hostname}.crt`,
			storageGeneration: "1",
			fingerprintSha256: "ab".repeat(32),
			notAfter: new Date("2030-01-01T00:00:00Z"),
		});
		vi.mocked(listEdgeHostnames).mockResolvedValue([
			{ hostname, source: "custom_domain", customDomainId: domainId },
		]);
		gcp = {
			listObjects: async () => [
				{
					name: `caddy/certificates/synthetic/${hostname}/${hostname}.crt`,
					generation: "1",
					updated: new Date().toISOString(),
				},
			],
			listCertificates: async () => [
				{
					id: edgeResourceId(hostname),
					labels: { "managed-by": "ploy-edge-tls" },
				},
			],
			listMapEntries: async () => [
				{
					id: edgeResourceId(hostname),
					hostname,
					managed: true,
					state: "ACTIVE",
					certificateIds: [edgeResourceId(hostname)],
					createdAt: new Date(),
				},
			],
			downloadObject: vi.fn(async () => {
				throw new Error("No certificate/private-key bytes in this oracle");
			}),
			createCertificate: vi.fn(),
			updateCertificate: vi.fn(),
			deleteCertificate: vi.fn(),
			createMapEntry: vi.fn(),
			deleteMapEntry: vi.fn(),
		};
	});
	afterEach(async () => {
		if (config.servingProfile) {
			await redisClient.del(
				new ServingEvidenceStore(redisClient, config.servingProfile.policy).key(
					{ hostname, bindingId: domainId },
				),
				servingIpv6HistoryKey(hostname),
			);
		}
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, orgId));
		await db
			.delete(tables.edgeCertificate)
			.where(
				inArray(tables.edgeCertificate.hostname, [
					hostname,
					config.platformDomain,
					`*.${config.platformDomain}`,
				]),
			);
	});
	describe("actual sync first-verification and retry guard", () => {
		it("does not inherit a legacy SYNCED row as first-domain serving proof", async () => {
			await runEdgeCertificateSync(config, gcp);
			expect(
				(
					await db.query.customDomain.findFirst({
						where: { id: { eq: domainId } },
					})
				)?.verified,
			).toBe(false);
			expect(
				(
					await db.query.edgeCertificate.findFirst({
						where: { hostname: { eq: hostname } },
					})
				)?.state,
			).toBe(EdgeCertificateState.ISSUING);
			expect(gcp.downloadObject).not.toHaveBeenCalled();
		});
		it("retries transactional promotion after an earlier row/domain interruption", async () => {
			await runEdgeCertificateSync(config, gcp, new Date(), stableProofFixture);
			expect(
				(
					await db.query.customDomain.findFirst({
						where: { id: { eq: domainId } },
					})
				)?.verified,
			).toBe(true);
			expect(
				(
					await db.query.edgeCertificate.findFirst({
						where: { hostname: { eq: hostname } },
					})
				)?.state,
			).toBe(EdgeCertificateState.SYNCED);
		});
		it("runs actual sync through real native TLS and atomic stores before first verification", async () => {
			const certificate = selfSignedCertificate([hostname]);
			const fingerprint = new X509Certificate(certificate.chain).fingerprint256;
			await db
				.update(tables.edgeCertificate)
				.set({ fingerprintSha256: fingerprint })
				.where(eq(tables.edgeCertificate.hostname, hostname));
			const policy = {
				...testPolicy,
				roundBudgetMs: 3000,
				maximumGapMs: 60000,
				maximumReceiptAgeMs: 1500,
				claimTtlMs: 10000,
				evidenceTtlMs: 90000,
			};
			config.servingProfile = {
				gatewayAddresses: ["127.0.0.1"],
				plannedFamilies: ["ipv4"],
				policy,
			};
			const server = createServer(
				{ key: certificate.privateKey, cert: certificate.chain },
				(socket) => socket.end(),
			);
			server.on("tlsClientError", () => {});
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string") {
				throw new Error("Expected loopback TLS fixture");
			}
			const query: PublicationQuery = async (_resolver, name, type) =>
				type === 1
					? {
							Status: 0,
							TC: false,
							Question: [{ name, type }],
							Answer: [{ name, type, TTL: 300, data: "192.0.2.1" }],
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
							connect({
								...options,
								port: address.port,
								ca: certificate.chain,
							}),
						claim,
					),
			});
			try {
				await runEdgeCertificateSync(config, gcp, new Date(), verify);
				expect(
					(
						await db.query.customDomain.findFirst({
							where: { id: { eq: domainId } },
						})
					)?.verified,
				).toBe(false);
				await runEdgeCertificateSync(config, gcp, new Date(), verify);
				expect(
					(
						await db.query.customDomain.findFirst({
							where: { id: { eq: domainId } },
						})
					)?.verified,
				).toBe(false);
				await setTimeout(60);
				await runEdgeCertificateSync(config, gcp, new Date(), verify);
				expect(
					(
						await db.query.customDomain.findFirst({
							where: { id: { eq: domainId } },
						})
					)?.verified,
				).toBe(true);
				expect(gcp.downloadObject).not.toHaveBeenCalled();
			} finally {
				await new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				);
			}
		});
		it("preserves verifiedAt and retries post-commit resolver invalidation", async () => {
			vi.mocked(invalidateSWRCache).mockRejectedValueOnce(
				new Error("synthetic cache failure"),
			);
			await runEdgeCertificateSync(config, gcp, new Date(), stableProofFixture);
			const before = await db.query.customDomain.findFirst({
				where: { id: { eq: domainId } },
			});
			await runEdgeCertificateSync(config, gcp, new Date(), stableProofFixture);
			const after = await db.query.customDomain.findFirst({
				where: { id: { eq: domainId } },
			});
			expect(after?.verified).toBe(true);
			expect(after?.verifiedAt).toEqual(before?.verifiedAt);
			expect(invalidateSWRCache).toHaveBeenCalledTimes(2);
			expect(
				(
					await db.query.edgeCertificate.findFirst({
						where: { hostname: { eq: hostname } },
					})
				)?.lastError,
			).toBeNull();
		});
	});
}
registerSyncServingTests();
