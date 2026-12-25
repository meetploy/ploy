import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createPrivateProfileExecution } from "./private-profile-runtime.js";

import type * as DatabaseModule from "@meetploy/db";
import type {
	PrivateConnectionState,
	SandboxRuntime,
	StoredExecutionLease,
	StoredPrivateProfile,
} from "@meetploy/sandbox-core";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	connection: vi.fn(),
	saveConnection: vi.fn(),
	profile: vi.fn(),
	saveProfile: vi.fn(),
	reserveLease: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: { query: { sandboxProjectPolicy: { findFirst: mocks.policy } } },
}));
vi.mock("./private-profile-store.js", () => ({
	privateProfileStore: {
		withConnectionLock: async (_scope: unknown, run: () => Promise<unknown>) =>
			await run(),
		connection: mocks.connection,
		saveConnection: mocks.saveConnection,
		profile: mocks.profile,
		saveProfile: mocks.saveProfile,
		lease: async () => null,
		activeLease: async () => null,
		reserveLease: mocks.reserveLease,
	},
}));

const NOW = 2_000_000_000_000;
const HOUR_MS = 3_600_000;
const unused = () => {
	throw new Error("unused");
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(Date, "now").mockReturnValue(NOW);
	vi.stubEnv("ENCRYPTION_KEY", "k".repeat(32));
	let connection: PrivateConnectionState | null = null;
	let profile: StoredPrivateProfile | null = null;
	mocks.connection.mockImplementation(async () => connection);
	mocks.saveConnection.mockImplementation(async (_scope, value) => {
		connection = value;
	});
	mocks.profile.mockImplementation(async () => profile);
	mocks.saveProfile.mockImplementation(async (value) => {
		profile = value;
	});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** Provision a one-hour profile, then reserve the longest lease it allows. */
async function reserveUnderPolicy(ttlSeconds: unknown) {
	mocks.policy.mockResolvedValue({
		provider: "boat",
		disabledAt: null,
		provenance: { executionLimits: { machineType: "small", ttlSeconds } },
	});
	const { service } = createPrivateProfileExecution(
		{ name: "boat" } as SandboxRuntime,
		unused,
		unused,
	);
	const { profileId } = await service.provision({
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
		expiresAt: NOW + HOUR_MS,
		files: [
			{
				name: "auth.json",
				contentBase64: Buffer.from("fixture").toString("base64"),
			},
		],
	});
	return await service.reserve("project", profileId, {
		leaseId: "lease",
		taskId: "task",
		attemptId: "attempt",
		epoch: 1,
		leaseEpoch: 1,
		sandboxId: "sandbox",
		expiresAt: NOW + 3 * HOUR_MS,
	});
}

describe("private profiles keep their own one-hour policy ceiling", () => {
	test.each([
		[600, NOW + 600_000],
		[1800, NOW + 1_800_000],
		// The profile itself ends first, 60 s before its one-hour expiry.
		[3600, NOW + HOUR_MS - 60_000],
	])("a %i s policy still bounds the lease", async (ttl, hardNotAfter) => {
		expect((await reserveUnderPolicy(ttl)).hardNotAfter).toBe(hardNotAfter);
		const [lease] = mocks.reserveLease.mock.calls[0] as [StoredExecutionLease];
		expect(lease.expiresAt).toBe(hardNotAfter);
	});
	test.each([3601, 9120, 10800, 10801, 0, "3600", undefined])(
		"a %j s policy is refused before a lease is stored",
		async (ttl) => {
			await expect(reserveUnderPolicy(ttl)).rejects.toThrow(
				"PROTECTION_UNAVAILABLE",
			);
			expect(mocks.reserveLease).not.toHaveBeenCalled();
		},
	);
});
