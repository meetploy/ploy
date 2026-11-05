import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	PROFILE_WATCHDOG_MARGIN_MS,
	PrivateProfileError,
} from "@meetploy/sandbox-core";

import { advancePrivateProfileProof } from "./private-profile-proof.js";
import { PRIVATE_PROFILE_SOURCE_SHA256 } from "./private-profile-source.js";

import type { createPrivateProfileExecution } from "./private-profile-runtime.js";
import type {
	SandboxManager,
	SandboxRuntime,
	SandboxStore,
} from "@meetploy/sandbox-core";

interface Row {
	id: string;
	projectId: string;
	organizationId: string;
	sourceHash: string;
	templateSnapshotId: string;
	observations: Record<string, unknown>;
	createdAt: Date;
}
const mocks = vi.hoisted(() => ({
	row: null as Row | null,
	policy: vi.fn(),
	release: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	pool: {
		connect: async () => ({
			query: async () => ({ rows: [{ locked: true }] }),
			release: mocks.release,
		}),
	},
	db: {
		query: {
			sandboxProjectPolicy: { findFirst: mocks.policy },
			privateProfileProtectionEvidence: {
				findFirst: async () =>
					mocks.row ? structuredClone(mocks.row) : undefined,
			},
		},
		insert: () => ({
			values: (value: Omit<Row, "createdAt">) => ({
				returning: async () => {
					mocks.row = {
						...structuredClone(value),
						createdAt: new Date(Date.now()),
					};
					return [structuredClone(mocks.row)];
				},
			}),
		}),
		update: () => ({
			set: (value: { observations: Record<string, unknown> }) => ({
				where: async () => {
					if (mocks.row) {
						mocks.row.observations = structuredClone(value.observations);
					}
				},
			}),
		}),
	},
}));
beforeEach(() => {
	vi.clearAllMocks();
	mocks.row = null;
	mocks.policy.mockResolvedValue({
		projectId: "project",
		organizationId: "org",
		provider: "boat",
		templateSnapshotId: "snapshot",
		disabledAt: null,
	});
});
afterEach(() => vi.restoreAllMocks());
function fixture() {
	let now = 2_000_000_000_000,
		operation: "create" | "resume" = "create",
		running = true,
		expiryReason = "absolute-expiry";
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const receipt = {
		leaseId: "proof",
		sandboxId: "profile-proof-proof",
		scopeHash: "a".repeat(64),
		stopped: true,
		descendantsStopped: true,
		profileRemoved: true,
		fenceInstalled: true,
		protectionKind: "root-owned-file",
	};
	const service = {
		provision: vi.fn(async () => ({ profileId: "profile" })),
		reserve: vi.fn(
			async (
				_project: string,
				_profile: string,
				input: { expiresAt: number },
			) => ({ hardNotAfter: input.expiresAt }),
		),
		launch: vi.fn(async () => ({
			protection: {
				sourceKind: "root-owned-file",
				platformControlWriteDenied: true,
			},
		})),
		stop: vi.fn(async () => receipt),
		revoke: vi.fn(async () => ({ receipts: [receipt] })),
	};
	const execution = {
		service,
		runProof: async <T>(_project: string, run: () => Promise<T>) => await run(),
	} as unknown as ReturnType<typeof createPrivateProfileExecution>;
	const manager = {
		startProcess: vi.fn(async () => ({})),
		ensureRunning: vi.fn(async () => {
			operation = "resume";
			running = true;
		}),
	};
	const runtime = {
		name: "boat",
		absoluteLeaseReceipt: () => ({
			operation,
			requestedAt: now,
			expiresAt: Number(mocks.row?.observations.hardNotAfter),
			ttlSeconds: Math.floor(
				(Number(mocks.row?.observations.hardNotAfter) - now) / 1000,
			),
		}),
		stop: vi.fn(async () => {
			running = false;
		}),
		state: async () => (running ? "running" : "exited"),
		inspectState: async () => (running ? "running" : "stopped"),
		exec: vi.fn(async (_handle: string, command: string) => ({
			exitCode: 0,
			stderr: "",
			stdout: JSON.stringify(
				command.includes(" observe ")
					? {
							receipt,
							reason: expiryReason,
							watchdogDeadline:
								Number(mocks.row?.observations.hardNotAfter) -
								PROFILE_WATCHDOG_MARGIN_MS,
							observedAt: now,
							actorCount: 0,
						}
					: { actorCount: 1, watchdogAlive: true },
			),
		})),
	};
	const store = { find: async () => ({ id: "record", containerId: "handle" }) };
	const advance = () =>
		advancePrivateProfileProof(
			execution,
			runtime as unknown as SandboxRuntime,
			manager as unknown as SandboxManager,
			store as unknown as SandboxStore,
			{ projectId: "project", organizationId: "org" },
			"proof",
		);
	return {
		advance,
		service,
		manager,
		runtime,
		setTime: (value: number) => {
			now = value;
		},
		setRunning: (value: boolean) => {
			running = value;
		},
		setExpiryReason: (value: string) => {
			expiryReason = value;
		},
	};
}
function proofTests() {
	test("availability evidence requires actual phase observations, not caller flags", async () => {
		const f = fixture();
		expect((await f.advance()).phase).toBe("prepared");
		expect((await f.advance()).phase).toBe("initialized");
		expect((await f.advance()).phase).toBe("waiting");
		expect(f.manager.startProcess).toHaveBeenCalledTimes(2);
		const end = Number(mocks.row?.observations.hardNotAfter);
		f.setTime(end - PROFILE_WATCHDOG_MARGIN_MS + 1);
		expect((await f.advance()).phase).toBe("provider-wait");
		f.setRunning(false);
		f.setTime(end);
		const complete = await f.advance();
		expect(complete.available).toBe(true);
		expect(f.service.stop).toHaveBeenCalledOnce();
		expect(mocks.row?.observations).toMatchObject({
			kind: "hosted-kernel-and-absolute-expiry",
			createTtlClipped: true,
			resumeTtlClipped: true,
			rootWatchdogExpired: true,
			providerStopped: true,
			profileRemoved: true,
			nativePromptsSubmitted: 0,
			promptReplayTested: false,
		});
		expect(mocks.row?.observations).not.toHaveProperty("noPromptReplay");
	});
	test("an interrupted initializer cleans up rather than replaying a launch", async () => {
		const f = fixture();
		await f.advance();
		if (mocks.row) {
			mocks.row.observations.phase = "initializing";
		}
		const result = await f.advance();
		expect(result).toMatchObject({
			phase: "failed",
			available: false,
			reason: "PRIVATE_PROFILE_OPERATION_UNCERTAIN",
		});
		expect(f.service.launch).not.toHaveBeenCalled();
		expect(f.service.revoke).toHaveBeenCalledOnce();
	});
	test("resume inability cannot produce capability or restart an original prompt", async () => {
		const f = fixture();
		await f.advance();
		await f.advance();
		f.manager.ensureRunning.mockRejectedValueOnce(
			new Error("fixture-no-resume"),
		);
		const result = await f.advance();
		expect(result.phase).toBe("failed");
		expect(result.available).toBe(false);
		expect(f.service.revoke).toHaveBeenCalledOnce();
		expect(f.service.launch).toHaveBeenCalledOnce();
	});
	test("an ordinary/manual stop is not accepted as absolute expiry evidence", async () => {
		const f = fixture();
		await f.advance();
		await f.advance();
		await f.advance();
		f.setTime(
			Number(mocks.row?.observations.hardNotAfter) -
				PROFILE_WATCHDOG_MARGIN_MS +
				1,
		);
		f.setExpiryReason("revoked");
		const result = await f.advance();
		expect(result).toMatchObject({ phase: "failed", available: false });
		expect(f.service.revoke).toHaveBeenCalledOnce();
	});
	test("source or selected template changes invalidate a pending proof", async () => {
		const f = fixture();
		await f.advance();
		if (mocks.row) {
			mocks.row.sourceHash = "b".repeat(64);
		}
		expect(PRIVATE_PROFILE_SOURCE_SHA256).not.toBe("b".repeat(64));
		await expect(f.advance()).rejects.toThrow("PROFILE_INVALID");
		expect(f.service.launch).not.toHaveBeenCalled();
	});
	test("pending storage erase remains unavailable and cleanup-only retry survives absolute lease expiry", async () => {
		const f = fixture();
		await f.advance();
		await f.advance();
		await f.advance();
		const end = Number(mocks.row?.observations.hardNotAfter);
		f.setTime(end - PROFILE_WATCHDOG_MARGIN_MS + 1);
		await f.advance();
		f.setRunning(false);
		f.setTime(end);
		f.service.stop.mockRejectedValueOnce(
			new PrivateProfileError("REVOCATION_INCOMPLETE"),
		);
		const pending = await f.advance();
		expect(pending).toMatchObject({
			phase: "cleanup",
			available: false,
			reason: "REVOCATION_INCOMPLETE",
		});
		expect(mocks.row?.observations.kind).toBe("hosted-proof-operation");
		expect(f.service.revoke).not.toHaveBeenCalled();
		f.setTime(end + 3600000);
		const done = await f.advance();
		expect(done).toMatchObject({ phase: "complete", available: true });
		expect(f.service.launch).toHaveBeenCalledOnce();
		expect(f.manager.startProcess).toHaveBeenCalledTimes(2);
		expect(f.service.stop).toHaveBeenCalledTimes(2);
	});
}
describe(
	"hosted proof orchestration model (not hosted verification)",
	proofTests,
);
