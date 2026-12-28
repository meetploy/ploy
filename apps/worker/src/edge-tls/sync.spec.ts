import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { invalidateSWRCache } from "@meetploy/cache";
import {
	db,
	EdgeCertificateState,
	eq,
	inArray,
	listEdgeHostnames,
	ProjectKind,
	tables,
} from "@meetploy/db";

import { edgeResourceId, PRIMARY_MAP_ENTRY_ID } from "./certificate.js";
import { runEdgeCertificateSync as runSyncWithServing } from "./sync.js";
import { hasOpenssl, selfSignedCertificate } from "./test-certificates.js";

import type { StorageObject } from "./caddy-storage.js";
import type { EdgeTlsConfig } from "./config.js";
import type { EdgeTlsGcp, MapEntry } from "./gcp.js";
import type { ServingVerifier } from "./serving-runtime.js";
import type { TestCertificate } from "./test-certificates.js";
import type * as MeetployCache from "@meetploy/cache";
import type * as MeetployDb from "@meetploy/db";

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal<typeof MeetployDb>();
	return { ...actual, listEdgeHostnames: vi.fn() };
});

vi.mock("@meetploy/cache", async (importOriginal) => {
	const actual = await importOriginal<typeof MeetployCache>();
	return { ...actual, invalidateSWRCache: vi.fn() };
});

const ISSUER = "acme-v02.api.letsencrypt.org-directory";
const PLATFORM = "synctest.example";
const CUSTOMER = "app.synctest-customer.example";
const HOSTNAMES = [PLATFORM, `*.${PLATFORM}`, CUSTOMER];
const ORG_ID = "edge-sync-test-org";
const PROJECT_ID = "edge-sync-test-project";

const config: EdgeTlsConfig = {
	gcpProject: "test",
	certificateMap: "ploy-edge",
	storageBucket: "certs",
	storagePrefix: "caddy",
	issuerHost: "localhost",
	issuerPort: 443,
	platformDomain: PLATFORM,
	cnameTargets: [`edge.${PLATFORM}`, PLATFORM],
	edgeIps: new Set(["192.0.2.1"]),
	dnsResolvers: ["127.0.0.1"],
	maxUploadsPerRun: 60,
	removalGraceMs: 10 * 60 * 1000,
	certificateQuota: 1000,
};

function directory(hostname: string): string {
	return hostname.replace(/^\*/, "wildcard_");
}

/** In-memory Caddy storage plus Certificate Manager. */
class FakeGcp implements EdgeTlsGcp {
	public objects = new Map<string, { body: string; generation: number }>();
	public certificates = new Map<string, string>();
	public entries = new Map<string, MapEntry>();
	public writes: string[] = [];

	public store(hostname: string, certificate: TestCertificate): void {
		const base = `caddy/certificates/${ISSUER}/${directory(hostname)}/${directory(hostname)}`;
		for (const [suffix, body] of [
			[".crt", certificate.chain],
			[".key", certificate.privateKey],
		] as const) {
			const previous = this.objects.get(base + suffix)?.generation ?? 0;
			this.objects.set(base + suffix, { body, generation: previous + 1 });
		}
	}

	public async listObjects(): Promise<StorageObject[]> {
		return [...this.objects.entries()].map(([name, object]) => ({
			name,
			generation: String(object.generation),
			updated: new Date(object.generation * 1000).toISOString(),
		}));
	}

	public async downloadObject(_bucket: string, name: string): Promise<string> {
		const object = this.objects.get(name);
		if (!object) {
			throw new Error(`missing ${name}`);
		}
		return object.body;
	}

	public async listCertificates() {
		return [...this.certificates.keys()].map((id) => ({
			id,
			labels: { "managed-by": "ploy-edge-tls" },
		}));
	}

	public async createCertificate(id: string, _hostname: string, pem: string) {
		this.writes.push(`create-certificate:${id}`);
		this.certificates.set(id, pem);
	}

	public async updateCertificate(id: string, pem: string) {
		this.writes.push(`update-certificate:${id}`);
		this.certificates.set(id, pem);
	}

	public async deleteCertificate(id: string) {
		this.writes.push(`delete-certificate:${id}`);
		this.certificates.delete(id);
	}

	public async listMapEntries() {
		return [...this.entries.values()];
	}

	public async createMapEntry(
		id: string,
		target: { hostname: string } | { primary: true },
		certificateId: string,
	) {
		this.writes.push(`create-entry:${id}`);
		this.entries.set(id, {
			id,
			managed: true,
			hostname: "hostname" in target ? target.hostname : null,
			certificateIds: [certificateId],
			state: "PENDING",
			createdAt: new Date(),
		});
	}

	public async deleteMapEntry(id: string) {
		this.writes.push(`delete-entry:${id}`);
		this.entries.delete(id);
	}

	/** Google finished propagating every map entry to its front ends. */
	public activate(): void {
		for (const entry of this.entries.values()) {
			entry.state = "ACTIVE";
		}
	}
}

async function cleanRows(): Promise<void> {
	await db
		.delete(tables.edgeCertificate)
		.where(inArray(tables.edgeCertificate.hostname, HOSTNAMES));
}

async function row(hostname: string) {
	return await db.query.edgeCertificate.findFirst({
		where: { hostname: { eq: hostname } },
	});
}

describe.skipIf(!hasOpenssl())("runEdgeCertificateSync", () => {
	let certificates: Record<string, TestCertificate>;
	let gcp: FakeGcp;

	let customDomainId: string;

	async function customDomainVerified(): Promise<boolean | undefined> {
		const domain = await db.query.customDomain.findFirst({
			where: { id: { eq: customDomainId } },
			columns: { verified: true },
		});
		return domain?.verified;
	}

	beforeAll(async () => {
		certificates = Object.fromEntries(
			HOSTNAMES.map((hostname) => [
				hostname,
				selfSignedCertificate([hostname]),
			]),
		);

		await db
			.insert(tables.organization)
			.values({ id: ORG_ID, name: "Edge sync test org" })
			.onConflictDoNothing();
		await db
			.insert(tables.project)
			.values({
				id: PROJECT_ID,
				organizationId: ORG_ID,
				name: "Edge sync test project",
				kind: ProjectKind.DYNAMIC,
				deploymentUrl: PROJECT_ID,
			})
			.onConflictDoNothing();
		await db
			.delete(tables.customDomain)
			.where(eq(tables.customDomain.projectId, PROJECT_ID));
		const [domain] = await db
			.insert(tables.customDomain)
			.values({
				projectId: PROJECT_ID,
				domain: CUSTOMER,
				branch: "main",
				verified: false,
			})
			.returning({ id: tables.customDomain.id });
		customDomainId = domain.id;
	});

	beforeEach(async () => {
		await cleanRows();
		await db
			.update(tables.customDomain)
			.set({ verified: false, verifiedAt: null })
			.where(eq(tables.customDomain.id, customDomainId));
		gcp = new FakeGcp();
		vi.mocked(listEdgeHostnames).mockResolvedValue([
			{ hostname: CUSTOMER, source: "custom_domain", customDomainId },
		]);
		vi.mocked(invalidateSWRCache).mockClear();
	});

	afterAll(async () => {
		await cleanRows();
		await db
			.delete(tables.customDomain)
			.where(eq(tables.customDomain.projectId, PROJECT_ID));
		await db.delete(tables.project).where(eq(tables.project.id, PROJECT_ID));
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, ORG_ID));
	});

	it("uploads every stored certificate and maps it to its hostname", async () => {
		for (const hostname of HOSTNAMES) {
			gcp.store(hostname, certificates[hostname]);
		}

		const result = await runEdgeCertificateSync(config, gcp);

		expect(result).toMatchObject({ uploaded: 3, failed: 0, removed: 0 });
		for (const hostname of HOSTNAMES) {
			const id = edgeResourceId(hostname);
			expect(gcp.certificates.get(id)).toBe(certificates[hostname].chain);
			expect(gcp.entries.get(id)?.hostname).toBe(hostname);
		}
		expect(gcp.entries.get(PRIMARY_MAP_ENTRY_ID)?.certificateIds).toEqual([
			edgeResourceId(`*.${PLATFORM}`),
		]);

		gcp.activate();
		await runEdgeCertificateSync(config, gcp);

		for (const hostname of HOSTNAMES) {
			expect((await row(hostname))?.state).toBe(EdgeCertificateState.SYNCED);
		}
	});

	it("keeps a hostname issuing until its map entry is ACTIVE", async () => {
		gcp.store(CUSTOMER, certificates[CUSTOMER]);

		await runEdgeCertificateSync(config, gcp);

		expect((await row(CUSTOMER))?.state).toBe(EdgeCertificateState.ISSUING);
		expect(await customDomainVerified()).toBe(false);
		expect(invalidateSWRCache).not.toHaveBeenCalled();

		gcp.writes = [];
		await runEdgeCertificateSync(config, gcp);
		expect(gcp.writes).toEqual([]);
		expect((await row(CUSTOMER))?.state).toBe(EdgeCertificateState.ISSUING);

		gcp.activate();
		await runEdgeCertificateSync(config, gcp);

		expect(gcp.writes).toEqual([]);
		expect((await row(CUSTOMER))?.state).toBe(EdgeCertificateState.SYNCED);
		expect(await customDomainVerified()).toBe(true);
		expect(invalidateSWRCache).toHaveBeenCalledWith(
			`deployment-resolver-target:${CUSTOMER}`,
		);
	});

	it("reports a map entry that stays PENDING", async () => {
		gcp.store(CUSTOMER, certificates[CUSTOMER]);
		await runEdgeCertificateSync(config, gcp);
		expect((await row(CUSTOMER))?.lastError).toBeNull();

		await runEdgeCertificateSync(
			config,
			gcp,
			new Date(Date.now() + 31 * 60 * 1000),
		);

		const pending = await row(CUSTOMER);
		expect(pending?.state).toBe(EdgeCertificateState.ISSUING);
		expect(pending?.lastError).toMatch(/still PENDING after 30 minutes/);
		expect(await customDomainVerified()).toBe(false);
	});

	it("does not write again until Caddy renews a certificate", async () => {
		gcp.store(CUSTOMER, certificates[CUSTOMER]);
		await runEdgeCertificateSync(config, gcp);
		gcp.activate();
		await runEdgeCertificateSync(config, gcp);
		gcp.writes = [];

		await runEdgeCertificateSync(config, gcp);
		expect(gcp.writes).toEqual([]);

		const renewed = selfSignedCertificate([CUSTOMER]);
		gcp.store(CUSTOMER, renewed);
		await runEdgeCertificateSync(config, gcp);

		expect(gcp.writes).toEqual([
			`update-certificate:${edgeResourceId(CUSTOMER)}`,
		]);
		expect(gcp.certificates.get(edgeResourceId(CUSTOMER))).toBe(renewed.chain);
		expect((await row(CUSTOMER))?.state).toBe(EdgeCertificateState.SYNCED);
	});

	it("waits for DNS before issuing a hostname Caddy has no certificate for", async () => {
		const result = await runEdgeCertificateSync(config, gcp);

		expect(result.missingInStorage).toBe(3);
		expect(gcp.writes).toEqual([]);
		const customer = await row(CUSTOMER);
		expect(customer?.state).toBe(EdgeCertificateState.WAITING_DNS);
		expect(customer?.nextDnsCheckAt).not.toBeNull();
	});

	it("rejects a certificate that does not cover exactly the hostname", async () => {
		gcp.store(CUSTOMER, selfSignedCertificate([CUSTOMER, `www.${CUSTOMER}`]));

		const result = await runEdgeCertificateSync(config, gcp);

		expect(result.failed).toBe(1);
		expect(gcp.writes).toEqual([]);
		expect((await row(CUSTOMER))?.lastError).toMatch(/Certificate covers/);
	});

	it("leaves map entries it did not create alone", async () => {
		gcp.entries.set("manual", {
			id: "manual",
			managed: false,
			hostname: "manual.example",
			certificateIds: ["manual-cert"],
			state: "ACTIVE",
			createdAt: null,
		});
		gcp.certificates.set("manual-cert", "pem");

		await runEdgeCertificateSync(config, gcp);
		await runEdgeCertificateSync(
			config,
			gcp,
			new Date(Date.now() + config.removalGraceMs + 1000),
		);

		expect(gcp.entries.has("manual")).toBe(true);
		expect(gcp.writes).not.toContain("delete-entry:manual");
	});

	it("removes a hostname's certificate after the grace period", async () => {
		gcp.store(CUSTOMER, certificates[CUSTOMER]);
		await runEdgeCertificateSync(config, gcp);

		vi.mocked(listEdgeHostnames).mockResolvedValue([]);
		gcp.writes = [];
		const start = new Date();

		await runEdgeCertificateSync(config, gcp, start);
		expect(gcp.writes).toEqual([]);
		expect((await row(CUSTOMER))?.removalRequestedAt).not.toBeNull();

		await runEdgeCertificateSync(
			config,
			gcp,
			new Date(start.getTime() + config.removalGraceMs + 1000),
		);

		const id = edgeResourceId(CUSTOMER);
		expect(gcp.writes).toEqual([
			`delete-entry:${id}`,
			`delete-certificate:${id}`,
		]);
		expect(await row(CUSTOMER)).toBeUndefined();
	});
});
async function runEdgeCertificateSync(
	config: EdgeTlsConfig,
	gcp: EdgeTlsGcp,
	now?: Date,
) {
	// Upload/GC fixture: serving proof is tested independently with native TLS and atomic stores.
	const observedServing: ServingVerifier = async (context, promote) => {
		if (!context.mapActive) {
			return { ready: false, reset: false };
		}
		return {
			ready: await db.transaction(async (transaction) => {
				await transaction
					.update(tables.edgeCertificate)
					.set({ lastError: "SERVING_PROOF_ROUND_INCOMPLETE" })
					.where(eq(tables.edgeCertificate.hostname, context.hostname));
				return await promote(transaction);
			}),
			reset: false,
		};
	};
	return await runSyncWithServing(config, gcp, now, observedServing);
}
