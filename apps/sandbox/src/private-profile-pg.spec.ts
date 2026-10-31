import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { db, pool, sql, tables } from "@meetploy/db";
import {
	PrivateProfileService,
	type ProfileProvisionInput,
	type StoredExecutionLease,
} from "@meetploy/sandbox-core";

import { privateProfileStore } from "./private-profile-store.js";

const enabled = process.env.PLOY_PRIVATE_PROFILE_PG_TEST === "1";
const org = "profile-pg-" + randomUUID(),
	project = "profile-pg-" + randomUUID();
async function seed() {
	if (!enabled) {
		return;
	}
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		url.pathname !== "/ploytest"
	) {
		throw new Error("Dedicated local fixture database required");
	}
	await db
		.insert(tables.organization)
		.values({ id: org, name: "Private profile synthetic fixture" });
	await db.insert(tables.project).values({
		id: project,
		organizationId: org,
		name: "Private profile synthetic fixture",
		deploymentUrl: project + ".example.test",
	});
}
async function cleanup() {
	if (enabled) {
		await db.delete(tables.project).where(sql`${tables.project.id}=${project}`);
		await db
			.delete(tables.organization)
			.where(sql`${tables.organization.id}=${org}`);
	}
	await pool.end();
}
beforeAll(seed);
afterAll(cleanup);
function fixture() {
	const connectionId = randomUUID();
	let now = Date.now();
	const stop = vi.fn(async (lease: StoredExecutionLease) => ({
		leaseId: lease.leaseId,
		sandboxId: lease.sandboxId,
		scopeHash: lease.scopeHash,
		stopped: true,
		descendantsStopped: true,
		profileRemoved: true,
		fenceInstalled: true,
		protectionKind: "root-owned-file" as const,
	}));
	const service = new PrivateProfileService(
		privateProfileStore,
		{
			sourceHash: "a".repeat(64),
			capability: async () => ({
				available: false,
				reason: "HOSTED_PROOF_REQUIRED",
			}),
			policyNotAfter: async () => now + 600000,
			initialize: async () => {
				throw new Error(
					"No hosted inference or provider mutations in PG fixture",
				);
			},
			stop,
		},
		() => [Buffer.alloc(32, 1)],
		() => now,
	);
	const input: ProfileProvisionInput = {
		organizationId: org,
		projectId: project,
		ownerId: "fixture-owner",
		ownerIssuer: "https://identity.example.test",
		ownerSubject: "subject",
		tenantId: "fixture-tenant",
		connectionId,
		family: "codex",
		provider: "openai",
		providerIssuer: "https://provider.example.test",
		providerAccountHash: "b".repeat(64),
		version: 1,
		expiresAt: now + 3600000,
		files: [
			{
				name: "auth.json",
				contentBase64: Buffer.from("dummy-pg-private-profile").toString(
					"base64",
				),
			},
		],
	};
	const lease = {
		leaseId: randomUUID(),
		taskId: randomUUID(),
		attemptId: randomUUID(),
		epoch: 1,
		leaseEpoch: 1,
		sandboxId: randomUUID(),
		expiresAt: now + 3000000,
	};
	return {
		service,
		stop,
		input,
		lease,
		scope: {
			organizationId: org,
			projectId: project,
			ownerId: input.ownerId,
			connectionId,
		},
		advance: (ms: number) => {
			now += ms;
		},
	};
}
function pgTests() {
	test("stores only authenticated encrypted bytes and metadata in PostgreSQL", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		const row = await db.query.privateProtectedProfile.findFirst({
			where: { id: profile.profileId },
		});
		expect(row?.ciphertext).toMatch(/^ploy-profile:v1:/);
		expect(JSON.stringify(row)).not.toContain(f.input.files[0].contentBase64);
		expect(row?.files).toEqual(["auth.json"]);
		expect(JSON.stringify(row?.binding)).not.toContain("contentBase64");
	});
	test("atomically reserves a persistent sandbox reference and canonical connection slot", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		const result = await f.service.reserve(project, profile.profileId, f.lease);
		expect(result.leaseId).toBe(f.lease.leaseId);
		const sandbox = await db.query.sandbox.findFirst({
			where: { projectId: project, externalId: f.lease.sandboxId },
		});
		expect(sandbox?.protectedLease).toMatchObject({
			leaseId: f.lease.leaseId,
			scopeHash: result.scopeHash,
		});
		const row = await db.query.sandboxExecutionLease.findFirst({
			where: { id: f.lease.leaseId },
		});
		expect(row?.active).toBe(true);
		expect(result.hardNotAfter).toBeLessThan(f.lease.expiresAt);
		await expect(
			f.service.reserve(project, profile.profileId, {
				...f.lease,
				leaseId: randomUUID(),
				taskId: "second",
				sandboxId: randomUUID(),
			}),
		).rejects.toThrow("CONNECTION_BUSY");
	});
	test("database unique index independently prevents a second active connection lease", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		await f.service.reserve(project, profile.profileId, f.lease);
		const row = await db.query.sandboxExecutionLease.findFirst({
			where: { id: f.lease.leaseId },
		});
		expect(row).toBeTruthy();
		await expect(
			db.insert(tables.sandboxExecutionLease).values({
				id: randomUUID(),
				projectId: project,
				organizationId: org,
				ownerId: f.input.ownerId,
				connectionId: f.input.connectionId,
				version: 1,
				sandboxExternalId: randomUUID(),
				active: true,
				binding: {},
				expiresAt: new Date(Date.now() + 60000),
			}),
		).rejects.toThrow();
	});
	test("all-lease revoke repairs missing API rows using authoritative sandbox references", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		await f.service.reserve(project, profile.profileId, f.lease);
		await db
			.delete(tables.sandboxExecutionLease)
			.where(sql`${tables.sandboxExecutionLease.id}=${f.lease.leaseId}`);
		const receipt = await f.service.revoke(f.scope, 1);
		expect(receipt.receipts).toHaveLength(1);
		expect(f.stop).toHaveBeenCalledOnce();
		const row = await db.query.sandboxExecutionLease.findFirst({
			where: { id: f.lease.leaseId },
		});
		expect(row?.active).toBe(false);
		expect(row?.binding.stopReceipt).toMatchObject({
			stopped: true,
			profileRemoved: true,
			fenceInstalled: true,
		});
		await expect(f.service.provision(f.input)).rejects.toThrow(
			"PROFILE_REVOKED",
		);
	});
	test("failed process cleanup retains a durable fence and active admission slot", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		await f.service.reserve(project, profile.profileId, f.lease);
		f.stop.mockRejectedValueOnce(new Error("fixture-provider-down"));
		await expect(f.service.revoke(f.scope, 1)).rejects.toThrow(
			"REVOCATION_INCOMPLETE",
		);
		const state = await privateProfileStore.connection(f.scope);
		expect(state?.revokedThroughVersion).toBe(1);
		const ref = await privateProfileStore.activeLease(f.scope);
		expect(ref?.revokedAt).not.toBeNull();
		await expect(f.service.provision(f.input)).rejects.toThrow(
			"PROFILE_REVOKED",
		);
		expect((await f.service.revoke(f.scope, 1)).receipts).toHaveLength(1);
	});
	test("confirmed per-lease stop allows a later task without reauthorizing the connection", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		await f.service.reserve(project, profile.profileId, f.lease);
		await f.service.stop(project, f.lease.leaseId, f.lease.sandboxId);
		const next = await f.service.reserve(project, profile.profileId, {
			...f.lease,
			leaseId: randomUUID(),
			taskId: "next",
			sandboxId: randomUUID(),
		});
		expect(next.status).toBe("reserved");
		expect(
			(await privateProfileStore.connection(f.scope))?.revokedThroughVersion,
		).toBe(0);
	});
	test("accepted erase receipt survives missing API row and keeps the SQL slot active until erase completion", async () => {
		const f = fixture(),
			profile = await f.service.provision(f.input);
		await f.service.reserve(project, profile.profileId, f.lease);
		const lease = await privateProfileStore.lease(project, f.lease.leaseId);
		lease!.status = "stopping";
		lease!.revokedAt = Date.now();
		lease!.deletionReceipt = {
			provider: "boat",
			handle: "bx_pgfixture",
			operationId: "erase-pg-durable",
			acceptedAt: Date.now(),
			status: "pending",
			leaseId: lease!.leaseId,
			sandboxId: lease!.sandboxId,
			scopeHash: lease!.scopeHash,
		};
		await privateProfileStore.saveLease(lease!);
		await db
			.delete(tables.sandboxExecutionLease)
			.where(sql`${tables.sandboxExecutionLease.id}=${f.lease.leaseId}`);
		f.stop.mockImplementationOnce(async (current) => {
			expect(current.deletionReceipt?.operationId).toBe("erase-pg-durable");
			throw new Error("erase poll unavailable");
		});
		await expect(f.service.revoke(f.scope, 1)).rejects.toThrow(
			"REVOCATION_INCOMPLETE",
		);
		const pending = await db.query.sandboxExecutionLease.findFirst({
			where: { id: f.lease.leaseId },
		});
		expect(pending?.active).toBe(true);
		expect(pending?.binding.deletionReceipt).toMatchObject({
			operationId: "erase-pg-durable",
			status: "pending",
		});
		const refs = await privateProfileStore.sandboxLeases(f.scope, 1);
		expect(refs[0].deletionReceipt?.operationId).toBe("erase-pg-durable");
		f.stop.mockImplementationOnce(async (current) => {
			current.deletionReceipt = {
				...current.deletionReceipt!,
				status: "completed",
				completedAt: Date.now(),
			};
			return {
				leaseId: current.leaseId,
				sandboxId: current.sandboxId,
				scopeHash: current.scopeHash,
				stopped: true,
				descendantsStopped: true,
				profileRemoved: true,
				fenceInstalled: true,
				protectionKind: "root-owned-file" as const,
			};
		});
		expect((await f.service.revoke(f.scope, 1)).receipts).toHaveLength(1);
		const completed = await db.query.sandboxExecutionLease.findFirst({
			where: { id: f.lease.leaseId },
		});
		expect(completed?.active).toBe(false);
		expect(completed?.binding.deletionReceipt).toMatchObject({
			operationId: "erase-pg-durable",
			status: "completed",
		});
	});
}
describe.skipIf(!enabled)(
	"actual local PostgreSQL private profile lifecycle",
	pgTests,
);
