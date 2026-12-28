import { describe, expect, test, vi } from "vitest";

import {
	PrivateProfileService,
	type PrivateConnectionState,
	type PrivateProfileStore,
	type ProfileProvisionInput,
	type StoredExecutionLease,
	type StoredPrivateProfile,
} from "./private-profile-service.js";

function fixture() {
	let now = 2_000_000_000_000;
	let state: PrivateConnectionState | null = null;
	const profiles = new Map<string, StoredPrivateProfile>(),
		leases = new Map<string, StoredExecutionLease>(),
		refs = new Map<string, StoredExecutionLease>();
	let tail = Promise.resolve();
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
	const initialize = vi.fn(async () => ({
		protection: { sourceKind: "root-owned-file" },
		sourceHash: "a".repeat(64),
	}));
	const capability = vi.fn(async () => ({
		available: true,
		reason: "fixture-only",
	}));
	const store: PrivateProfileStore = {
		async withConnectionLock(_scope, run) {
			let unlock: () => void = () => undefined;
			const prior = tail;
			tail = new Promise<void>((resolve) => {
				unlock = resolve;
			});
			await prior;
			try {
				return await run();
			} finally {
				unlock();
			}
		},
		connection: async () => structuredClone(state),
		saveConnection: async (_scope, value) => {
			state = structuredClone(value);
		},
		profile: async (projectId, id) => {
			const value = profiles.get(id);
			return value?.projectId === projectId ? structuredClone(value) : null;
		},
		saveProfile: async (value) => {
			profiles.set(value.profileId, structuredClone(value));
		},
		lease: async (projectId, id) => {
			const value = leases.get(id);
			return value?.projectId === projectId ? structuredClone(value) : null;
		},
		activeLease: async (scope) =>
			[...refs.values()].find(
				(lease) =>
					lease.projectId === scope.projectId &&
					lease.ownerId === scope.ownerId &&
					lease.connectionId === scope.connectionId &&
					!lease.stopReceipt,
			) ?? null,
		reserveLease: async (value) => {
			leases.set(value.leaseId, structuredClone(value));
			refs.set(value.leaseId, structuredClone(value));
		},
		saveLease: async (value) => {
			leases.set(value.leaseId, structuredClone(value));
			refs.set(value.leaseId, structuredClone(value));
		},
		sandboxLeases: async (scope, version) =>
			structuredClone(
				[...refs.values()].filter(
					(lease) =>
						lease.ownerId === scope.ownerId &&
						lease.connectionId === scope.connectionId &&
						lease.version <= version,
				),
			),
		fenceConnection: async (scope, version, time) => {
			for (const profile of profiles.values()) {
				if (
					profile.ownerId === scope.ownerId &&
					profile.connectionId === scope.connectionId &&
					profile.version <= version
				) {
					profile.revokedAt = time;
				}
			}
			for (const lease of refs.values()) {
				if (
					lease.ownerId === scope.ownerId &&
					lease.connectionId === scope.connectionId &&
					lease.version <= version
				) {
					lease.revokedAt = time;
				}
			}
		},
	};
	const platform = {
		sourceHash: "a".repeat(64),
		capability,
		policyNotAfter: async () => now + 600_000,
		initialize,
		stop,
	};
	const service = new PrivateProfileService(
		store,
		platform,
		() => [Buffer.alloc(32, 1)],
		() => now,
	);
	const input: ProfileProvisionInput = {
		organizationId: "org",
		projectId: "project",
		ownerId: "owner",
		ownerIssuer: "https://identity.example",
		ownerSubject: "subject",
		tenantId: "tenant",
		connectionId: "connection",
		family: "codex",
		provider: "openai",
		providerIssuer: "https://provider.example",
		providerAccountHash: "b".repeat(64),
		version: 1,
		expiresAt: now + 3_600_000,
		files: [
			{
				name: "auth.json",
				contentBase64: Buffer.from("dummy-secret").toString("base64"),
			},
		],
	};
	const leaseInput = {
		leaseId: "lease",
		taskId: "task",
		attemptId: "attempt",
		epoch: 1,
		leaseEpoch: 1,
		sandboxId: "sandbox",
		expiresAt: now + 3_000_000,
	};
	return {
		service,
		store,
		profiles,
		leases,
		refs,
		stop,
		initialize,
		capability,
		input,
		leaseInput,
		advance: (ms: number) => {
			now += ms;
		},
	};
}
function privateServiceTests() {
	test("persists authenticated ciphertext only and emits metadata only", async () => {
		const f = fixture();
		const meta = await f.service.provision(f.input);
		expect(JSON.stringify(meta)).not.toContain("dummy-secret");
		expect(JSON.stringify(meta)).not.toContain("contentBase64");
		const row = f.profiles.get(meta.profileId)!;
		expect(row.ciphertext).toMatch(/^ploy-profile:v1:/);
		expect(row.files).toEqual(["auth.json"]);
		expect(JSON.stringify(row)).not.toContain(f.input.files[0].contentBase64);
	});
	test("clips absolute lease to funded policy and preserves caller idempotency", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		const lease = await f.service.reserve(
			"project",
			profile.profileId,
			f.leaseInput,
		);
		expect(lease.leaseId).toBe("lease");
		expect(lease.hardNotAfter).toBe(2_000_000_600_000);
		expect(
			await f.service.reserve("project", profile.profileId, f.leaseInput),
		).toEqual(lease);
		await expect(
			f.service.reserve("project", profile.profileId, {
				...f.leaseInput,
				expiresAt: f.leaseInput.expiresAt + 1,
			}),
		).rejects.toThrow("LEASE_INVALID");
	});
	test("a profile lives at most one hour, whatever the approved machine TTL", async () => {
		const f = fixture();
		await expect(
			f.service.provision({
				...f.input,
				expiresAt: f.input.expiresAt + 1,
			}),
		).rejects.toThrow("PROFILE_EXPIRED");
		expect(f.profiles.size).toBe(0);
		expect((await f.service.provision(f.input)).expiresAt).toBe(
			2_000_000_000_000 + 3_600_000,
		);
	});
	test("one canonical connection admits only one concurrent task across families", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		const profile2 = await f.service.provision({
			...f.input,
			family: "opencode",
		});
		const results = await Promise.allSettled([
			f.service.reserve("project", profile.profileId, f.leaseInput),
			f.service.reserve("project", profile2.profileId, {
				...f.leaseInput,
				leaseId: "other",
				taskId: "other",
			}),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
	});
	test("capability missing is fail-closed before provider init", async () => {
		const f = fixture();
		f.capability.mockResolvedValue({
			available: false,
			reason: "HOSTED_KERNEL_PROOF_REQUIRED",
		});
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		await expect(
			f.service.launch("project", "lease", "sandbox"),
		).rejects.toThrow("PROTECTION_UNAVAILABLE");
		expect(f.initialize).not.toHaveBeenCalled();
	});
	test("lost initialization response never automatically replays a profile install or prompt", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		f.initialize.mockRejectedValueOnce(new Error("private-provider-error"));
		await expect(
			f.service.launch("project", "lease", "sandbox"),
		).rejects.toThrow("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
		await expect(
			f.service.launch("project", "lease", "sandbox"),
		).rejects.toThrow("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
		expect(f.initialize).toHaveBeenCalledOnce();
		expect(f.refs.get("lease")?.status).toBe("failed");
	});
	test("status metadata never initializes or resumes a sandbox", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		await f.service.metadata("project", profile.profileId);
		await f.service.leaseMetadata("project", "lease");
		expect(f.initialize).not.toHaveBeenCalled();
	});
	test("absolute expiry denies execution after a successful initialization", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		await f.service.launch("project", "lease", "sandbox");
		await f.service.assertExecution("project", "lease");
		f.advance(600_000);
		await expect(f.service.assertExecution("project", "lease")).rejects.toThrow(
			"LEASE_EXPIRED",
		);
	});
	test("per-lease stop fences and retains receipt without revoking connection version", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		const receipt = await f.service.stop("project", "lease", "sandbox");
		expect(
			(await f.service.leaseMetadata("project", "lease")).stopReceipt,
		).toEqual(receipt);
		await f.service.stop("project", "lease", "sandbox");
		expect(f.stop).toHaveBeenCalledOnce();
		await f.service.reserve("project", profile.profileId, {
			...f.leaseInput,
			leaseId: "next",
			taskId: "next",
			sandboxId: "next",
		});
	});
	test("all-lease revoke uses immutable sandbox refs even if every API lease row is missing", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		f.leases.clear();
		const receipt = await f.service.revoke(
			{
				organizationId: "org",
				projectId: "project",
				ownerId: "owner",
				connectionId: "connection",
			},
			1,
		);
		expect(receipt.receipts).toHaveLength(1);
		expect(f.stop).toHaveBeenCalledOnce();
		await expect(f.service.provision(f.input)).rejects.toThrow(
			"PROFILE_REVOKED",
		);
		await expect(f.service.assertExecution("project", "lease")).rejects.toThrow(
			"LEASE_REVOKED",
		);
	});
	test("partial revoke persists fence and refuses canonical handoff receipt", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		f.stop.mockRejectedValueOnce(new Error("provider unavailable"));
		await expect(
			f.service.revoke(
				{
					organizationId: "org",
					projectId: "project",
					ownerId: "owner",
					connectionId: "connection",
				},
				1,
			),
		).rejects.toThrow("REVOCATION_INCOMPLETE");
		await expect(f.service.provision(f.input)).rejects.toThrow(
			"PROFILE_REVOKED",
		);
		const result = await f.service.revoke(
			{
				organizationId: "org",
				projectId: "project",
				ownerId: "owner",
				connectionId: "connection",
			},
			1,
		);
		expect(result.receipts).toHaveLength(1);
	});
	test("a changed enforcement-source digest refuses new execution without replaying initialization", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		await f.service.launch("project", "lease", "sandbox");
		const lease = f.leases.get("lease")!;
		lease.sourceHash = "b".repeat(64);
		await expect(f.service.assertExecution("project", "lease")).rejects.toThrow(
			"PROTECTION_UNAVAILABLE",
		);
		expect(f.initialize).toHaveBeenCalledOnce();
	});
	test("a failed initialization retains its allocated provider receipt in sandbox refs, not public metadata", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		f.initialize.mockImplementationOnce(async () => {
			const saved = await f.store.lease("project", "lease");
			saved!.provisioningReceipt = {
				provider: "boat",
				handle: "bx_allocated",
				acquiredAt: Date.now(),
			};
			await f.store.saveLease(saved!);
			throw new Error("fixture-readiness-failure");
		});
		await expect(
			f.service.launch("project", "lease", "sandbox"),
		).rejects.toThrow("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
		expect(f.refs.get("lease")?.provisioningReceipt?.handle).toBe(
			"bx_allocated",
		);
		expect(
			await f.service.leaseMetadata("project", "lease"),
		).not.toHaveProperty("provisioningReceipt");
		f.leases.clear();
		await f.service.revoke(
			{
				projectId: "project",
				organizationId: "org",
				ownerId: "owner",
				connectionId: "connection",
			},
			1,
		);
		expect(f.stop.mock.calls[0][0].provisioningReceipt?.handle).toBe(
			"bx_allocated",
		);
	});
	test("a pending durable erase journal cannot be bypassed by a backend positive stop receipt", async () => {
		const f = fixture();
		const profile = await f.service.provision(f.input);
		await f.service.reserve("project", profile.profileId, f.leaseInput);
		const lease = await f.store.lease("project", "lease");
		lease!.deletionReceipt = {
			provider: "boat",
			handle: "bx_fixture",
			operationId: "erase-pending",
			acceptedAt: Date.now(),
			status: "pending",
			leaseId: "lease",
			sandboxId: "sandbox",
			scopeHash: lease!.scopeHash,
		};
		await f.store.saveLease(lease!);
		await expect(f.service.stop("project", "lease", "sandbox")).rejects.toThrow(
			"REVOCATION_INCOMPLETE",
		);
		expect(f.leases.get("lease")?.status).toBe("stopping");
		expect(f.leases.get("lease")?.stopReceipt).toBeUndefined();
		expect(f.refs.get("lease")?.deletionReceipt?.operationId).toBe(
			"erase-pending",
		);
		expect(
			await f.service.leaseMetadata("project", "lease"),
		).not.toHaveProperty("deletionReceipt");
	});
}
describe("private profile service lifecycle", privateServiceTests);
