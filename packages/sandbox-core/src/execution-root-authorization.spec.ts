import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import { signControllerReadyEvidence } from "./execution-proof-auth.js";
import {
	ExecutionRootAuthorizationGate,
	verifyExecutionRootSnapshot,
} from "./execution-root-authorization.js";

import type {
	ExecutionRootAuthorizationPin,
	ExecutionRootSnapshotRequest,
} from "./execution-root-authorization.js";

function fixture() {
	const pair = generateKeyPairSync("ed25519");
	const privateKey = pair.privateKey
		.export({ type: "pkcs8", format: "pem" })
		.toString();
	const hash = "a".repeat(64);
	const key = {
		issuerId: "platform",
		issuerRevision: 1,
		keyId: "evidence",
		keyRevision: 1,
		registryRevision: 1,
		role: "controller-evidence" as const,
		publicKey: pair.publicKey
			.export({ type: "spki", format: "pem" })
			.toString(),
		backendDeploymentId: "deployment",
		organizationId: "organization",
		projectId: "project",
		delegationHash: hash,
		status: "active" as const,
	};
	const subject = {
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		allocationIssuerId: "source",
		allocationId: "allocation",
		tenantId: "tenant",
		taskOwnerId: "owner",
		repositoryAuthorizationId: "repository",
		taskId: "task",
		conversationId: "conversation",
		attemptId: "attempt",
		epoch: 1,
		bootId: "runner-boot",
		assignedScopeHash: hash,
		physicalSandboxId: "_ploy:private-execution:v2:physical",
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: 1,
		executionExpiresAt: 100000,
		applicationRuntimeSha256: hash,
		controllerInstanceId: "controller",
		rootBootId: "root-boot",
		controllerRegistrationId: "registration",
	};
	const evidence = signControllerReadyEvidence(
		{
			version: 2,
			authorityClass: "platform-controller-evidence",
			platformIssuerId: key.issuerId,
			keyId: key.keyId,
			keyRevision: 1,
			registryRevision: 1,
			backendDeploymentId: "deployment",
			purpose: "execution-recovery",
			audience: "phantom:controller-evidence:deployment:v2",
			observedAt: 900,
			kind: "controller-ready",
			subject,
			platformControllerSha256: hash,
			registrationRevision: 1,
			allocationReceiptId: "allocation-receipt",
			providerObservationReceiptId: "observation",
			challengeHash: hash,
		},
		privateKey,
	);
	const pin: ExecutionRootAuthorizationPin = {
		subject: {
			...subject,
			executionAction: "bootstrap-pinned",
			expectedStageReceiptId: "controller-ready-receipt",
			credentialBindingHash: hash,
			credentialAuthorizationRevision: 1,
			controllerReadyEvidence: evidence,
		},
		issuerId: "source",
		issuerRevision: 1,
		keyRevision: 1,
		revocationRevision: 1,
		allocationCasRevision: 1,
		attemptCasRevision: 2,
		ownerRevision: 1,
		repositoryAuthorizationRevision: 1,
		configurationPolicyRevision: 1,
		policyPublicationHash: hash,
		controllerRegistrationRevision: 1,
	};
	let wall = 1000;
	let mono = 100;
	let responsePatch: Record<string, unknown> = {};
	const requests: ExecutionRootSnapshotRequest[] = [];
	function snapshot(
		request: ExecutionRootSnapshotRequest,
		patch: Record<string, unknown> = {},
	) {
		const body = {
			version: 2,
			authorityClass: "platform-execution-snapshot",
			platformIssuerId: key.issuerId,
			keyId: key.keyId,
			keyRevision: key.keyRevision,
			registryRevision: key.registryRevision,
			backendDeploymentId: key.backendDeploymentId,
			purpose: "execution-recovery",
			audience: "ploy:execution-control:v1",
			request,
			current: true,
			credentialCurrent: true,
			upstreamAuthorizationProofHash: hash,
			issuedAt: wall,
			expiresAt: request.expiresAt,
			...patch,
		};
		return {
			...body,
			signature: sign(
				null,
				executionSignedBytes(body),
				pair.privateKey,
			).toString("base64url"),
		};
	}
	const options = {
		trustedKey: key,
		installedController: evidence,
		readCurrentKey: vi.fn(
			async (_signal: AbortSignal): Promise<unknown> => structuredClone(key),
		),
		clock: () => wall,
		monotonic: () => mono,
		requestSnapshot: vi.fn(
			async (
				request: ExecutionRootSnapshotRequest,
				_signal: AbortSignal,
			): Promise<unknown> => {
				requests.push(request);
				return snapshot(request, responsePatch);
			},
		),
	};
	return {
		key,
		evidence,
		pin,
		hash,
		options,
		requests,
		snapshot,
		advance: (ms: number) => {
			wall += ms;
			mono += ms;
		},
		setMono: (value: number) => {
			mono = value;
		},
		setWall: (value: number) => {
			wall = value;
		},
		patch: (value: Record<string, unknown>) => {
			responsePatch = value;
		},
	};
}

describe("fixed Root execution authorization", () => {
	it("verifies actual Ed25519 snapshots and charges freshness from request START, not receipt", async () => {
		const f = fixture();
		f.options.requestSnapshot.mockImplementation(async (request) => {
			f.advance(200);
			return f.snapshot(request);
		});
		const gate = new ExecutionRootAuthorizationGate(f.options);
		const permit = await gate.authorize(f.pin, f.hash);
		permit.assertFresh();
		f.advance(49);
		permit.assertFresh();
		f.advance(1);
		expect(() => permit.assertFresh()).toThrow();
	});
	it("rejects a response at the exact 250ms boundary", async () => {
		const f = fixture();
		f.options.requestSnapshot.mockImplementation(async (request) => {
			f.advance(250);
			return f.snapshot(request);
		});
		await expect(
			new ExecutionRootAuthorizationGate(f.options).authorize(f.pin, f.hash),
		).rejects.toThrow();
	});
	it("invalidates every old permit on a failed refresh without last-good fallback", async () => {
		const f = fixture();
		const gate = new ExecutionRootAuthorizationGate(f.options);
		const old = await gate.authorize(f.pin, f.hash);
		f.options.requestSnapshot.mockRejectedValueOnce(new Error("offline"));
		await expect(gate.authorize(f.pin, f.hash)).rejects.toThrow();
		expect(() => old.assertFresh()).toThrow();
		expect(f.options.requestSnapshot).toHaveBeenCalledTimes(2);
	});
	it.each([
		"purpose",
		"audience",
		"authorityClass",
		"current",
		"credentialCurrent",
		"keyId",
		"keyRevision",
		"registryRevision",
		"platformIssuerId",
		"backendDeploymentId",
	])("rejects a correctly signed wrong %s", async (field) => {
		const f = fixture();
		f.patch({
			[field]: field.endsWith("Revision")
				? 2
				: field === "current" || field === "credentialCurrent"
					? false
					: "wrong",
		});
		await expect(
			new ExecutionRootAuthorizationGate(f.options).authorize(f.pin, f.hash),
		).rejects.toThrow();
	});
	it.each([
		"rootBootId",
		"controllerInstanceId",
		"physicalSandboxId",
		"attemptId",
		"allocationId",
		"taskOwnerId",
		"conversationId",
	])(
		"rejects changed installed %s BEFORE requesting authority",
		async (field) => {
			const f = fixture();
			const pin = { ...f.pin, subject: { ...f.pin.subject, [field]: "other" } };
			await expect(
				new ExecutionRootAuthorizationGate(f.options).authorize(pin, f.hash),
			).rejects.toThrow();
			expect(f.options.requestSnapshot).not.toHaveBeenCalled();
		},
	);
	it("cannot use a self-asserted or differently signed controller registration", () => {
		const f = fixture();
		expect(
			() =>
				new ExecutionRootAuthorizationGate({
					...f.options,
					installedController: {
						...f.evidence,
						subject: { ...f.evidence.subject, rootBootId: "replacement" },
					},
				}),
		).toThrow();
		expect(
			() =>
				new ExecutionRootAuthorizationGate({
					...f.options,
					trustedKey: { ...f.key, role: "platform-request" },
				}),
		).toThrow();
	});
	it("rejects replayed nonce and all echoed revision/action/credential changes", async () => {
		const f = fixture();
		const gate = new ExecutionRootAuthorizationGate(f.options);
		await gate.authorize(f.pin, f.hash);
		const first = f.snapshot(f.requests[0]);
		f.options.requestSnapshot.mockResolvedValue(first);
		await expect(gate.authorize(f.pin, f.hash)).rejects.toThrow();
		for (const patch of [
			{ allocationCasRevision: 2 },
			{ attemptCasRevision: 3 },
			{ issuerRevision: 2 },
			{ revocationRevision: 2 },
			{ ownerRevision: 2 },
			{ repositoryAuthorizationRevision: 2 },
		]) {
			f.options.requestSnapshot.mockImplementation(async (request) =>
				f.snapshot({ ...request, pin: { ...request.pin, ...patch } }),
			);
			await expect(gate.authorize(f.pin, f.hash)).rejects.toThrow();
		}
		for (const patch of [
			{ executionAction: "start-restored" as const },
			{ credentialBindingHash: "b".repeat(64) },
			{ credentialAuthorizationRevision: 2 },
			{ expectedStageReceiptId: "different-stage" },
		]) {
			f.options.requestSnapshot.mockImplementation(async (request) =>
				f.snapshot({
					...request,
					pin: {
						...request.pin,
						subject: { ...request.pin.subject, ...patch },
					},
				}),
			);
			await expect(gate.authorize(f.pin, f.hash)).rejects.toThrow();
		}
	});
	it("does not allow transport to mutate the expected nonce or control scope", async () => {
		const f = fixture();
		f.options.requestSnapshot.mockImplementation(async (request) => {
			request.pin.subject.expectedStageReceiptId = "injected-stage";
			return f.snapshot(request);
		});
		await expect(
			new ExecutionRootAuthorizationGate(f.options).authorize(f.pin, f.hash),
		).rejects.toThrow();
		expect(f.pin.subject.expectedStageReceiptId).toBe(
			"controller-ready-receipt",
		);
	});
	it("denies wall-clock rollback, monotonic rollback and deadline expiry", async () => {
		for (const change of [
			(f: ReturnType<typeof fixture>) => f.setWall(999),
			(f: ReturnType<typeof fixture>) => f.setMono(99),
			(f: ReturnType<typeof fixture>) => f.setWall(100000),
		]) {
			const f = fixture();
			const permit = await new ExecutionRootAuthorizationGate(
				f.options,
			).authorize(f.pin, f.hash);
			change(f);
			expect(() => permit.assertFresh()).toThrow();
		}
	});
	it("bounds a stalled transport even if it ignores AbortSignal; never retries", async () => {
		vi.useFakeTimers();
		try {
			const f = fixture();
			let signal: AbortSignal | undefined;
			f.options.requestSnapshot.mockImplementation(
				async (_request, received) => {
					signal = received;
					return await new Promise<never>(() => undefined);
				},
			);
			const pending = new ExecutionRootAuthorizationGate(f.options).authorize(
				f.pin,
				f.hash,
			);
			const rejected = expect(pending).rejects.toThrow(
				"EXECUTION_ROOT_AUTHORIZATION_INVALID",
			);
			await vi.advanceTimersByTimeAsync(250);
			await rejected;
			expect(signal?.aborted).toBe(true);
			expect(f.options.requestSnapshot).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
	it("rejects unknown fields, signature changes and revoked pinned keys", async () => {
		const f = fixture();
		await new ExecutionRootAuthorizationGate(f.options).authorize(
			f.pin,
			f.hash,
		);
		const request = f.requests[0];
		const snapshot = f.snapshot(request);
		expect(() =>
			verifyExecutionRootSnapshot(
				{ ...snapshot, extra: true },
				request,
				f.key,
				1000,
			),
		).toThrow();
		expect(() =>
			verifyExecutionRootSnapshot(
				{ ...snapshot, upstreamAuthorizationProofHash: "b".repeat(64) },
				request,
				f.key,
				1000,
			),
		).toThrow();
		expect(() =>
			verifyExecutionRootSnapshot(
				snapshot,
				request,
				{ ...f.key, status: "revoked" },
				1000,
			),
		).toThrow();
	});
	it("restart cannot carry permits to another gate or rebind its pinned root boot", async () => {
		const f = fixture();
		const old = new ExecutionRootAuthorizationGate(f.options);
		const permit = await old.authorize(f.pin, f.hash);
		old.invalidate();
		expect(() => permit.assertFresh()).toThrow();
		const restarted = new ExecutionRootAuthorizationGate(f.options);
		await expect(
			restarted.authorize(
				{
					...f.pin,
					subject: { ...f.pin.subject, rootBootId: "new-root-boot" },
				},
				f.hash,
			),
		).rejects.toThrow();
	});
});

describe("Root current trust", () => {
	it("rejects revocation AFTER construction, before and during a snapshot; clears prior permits", async () => {
		for (const phase of ["before", "during"]) {
			const f = fixture();
			const gate = new ExecutionRootAuthorizationGate(f.options);
			const permit = await gate.authorize(f.pin, f.hash);
			if (phase === "before") {
				f.options.readCurrentKey.mockResolvedValue({
					...f.key,
					status: "revoked",
				});
			} else {
				f.options.requestSnapshot.mockImplementation(async (request) => {
					f.options.readCurrentKey.mockResolvedValue({
						...f.key,
						status: "revoked",
					});
					return f.snapshot(request);
				});
			}
			await expect(gate.authorize(f.pin, f.hash)).rejects.toThrow();
			expect(() => permit.assertFresh()).toThrow();
		}
	});
	it("denies current trust outages, rotations and stalled lookups without fallback", async () => {
		for (const current of [
			null,
			{ keyRevision: 2 },
			{ registryRevision: 2 },
			{ delegationHash: "b".repeat(64) },
		]) {
			const f = fixture();
			f.options.readCurrentKey.mockResolvedValue(
				current === null ? null : { ...f.key, ...current },
			);
			await expect(
				new ExecutionRootAuthorizationGate(f.options).authorize(f.pin, f.hash),
			).rejects.toThrow();
			expect(f.options.requestSnapshot).not.toHaveBeenCalled();
		}
		vi.useFakeTimers();
		try {
			const f = fixture();
			f.options.readCurrentKey.mockImplementation(
				async () => await new Promise<never>(() => undefined),
			);
			const rejected = expect(
				new ExecutionRootAuthorizationGate(f.options).authorize(f.pin, f.hash),
			).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(250);
			await rejected;
			expect(f.options.requestSnapshot).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("Root permit quarantine", () => {
	it("never revives a permit after a clock or freshness failure", async () => {
		for (const bad of [NaN, Infinity, 999, 1000.5]) {
			const f = fixture();
			const permit = await new ExecutionRootAuthorizationGate(
				f.options,
			).authorize(f.pin, f.hash);
			f.setWall(bad);
			expect(() => permit.assertFresh()).toThrow();
			f.setWall(1000);
			expect(() => permit.assertFresh()).toThrow();
		}
	});
	it("includes CURRENT key lookup and upstream snapshot latency in the SAME request-start budget", async () => {
		const f = fixture();
		f.options.readCurrentKey.mockImplementation(async () => {
			f.advance(100);
			return f.key;
		});
		f.options.requestSnapshot.mockImplementation(async (request) => {
			f.advance(60);
			return f.snapshot(request);
		});
		await expect(
			new ExecutionRootAuthorizationGate(f.options).authorize(f.pin, f.hash),
		).rejects.toThrow();
	});
});
