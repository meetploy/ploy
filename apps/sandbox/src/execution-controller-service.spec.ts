import { generateKeyPairSync, randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { db, pool, tables } from "@meetploy/db";
import {
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionCanonicalHash,
	executionProofSubjectHash,
	initialAdmissionSubjectSchema,
	signExecutionProofResponse,
	trustedExecutionIssuerSchema,
	verifyExecutionSignature,
	verifyPlatformExecutionProofRequest,
} from "@meetploy/sandbox-core";

import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";
import {
	PrivateExecutionControllerService,
	createPrivatePlatformExecutionControllerService,
} from "./execution-controller-service.js";
import { executionLedgerStore as persistedStore } from "./execution-ledger-store.js";

import type { BoatRuntime } from "./boat-runtime.js";
import type {
	ExecutionAttemptRecord,
	ExecutionLedgerStore,
} from "@meetploy/sandbox-core";

function fixture() {
	const hash = "a".repeat(64);
	const keyPairs = (
		["platform-request", "controller-evidence", "backend-response"] as const
	).map((role) => {
		const pair = generateKeyPairSync("ed25519");
		return {
			privateKey: pair.privateKey
				.export({ type: "pkcs8", format: "pem" })
				.toString(),
			record: {
				issuerId: role === "backend-response" ? "source" : "platform",
				issuerRevision: 1,
				keyId: role,
				keyRevision: 1,
				registryRevision: 1,
				role,
				publicKey: pair.publicKey
					.export({ type: "spki", format: "pem" })
					.toString(),
				backendDeploymentId: "deployment",
				organizationId: "organization",
				projectId: "project",
				delegationHash: hash,
				status: "active" as const,
			},
		};
	});
	const [requestKey, evidenceKey, sourceKey] = keyPairs;
	const signer = (key: typeof requestKey) => ({
		issuerId: key.record.issuerId,
		keyId: key.record.keyId,
		keyRevision: 1,
		registryRevision: 1,
		privateKey: key.privateKey,
	});
	const issuer = trustedExecutionIssuerSchema.parse({
		id: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		backendPrincipalId: "backend",
		backendDeploymentId: "deployment",
		issuerRevision: 1,
		keyRevision: 1,
		publicKey: sourceKey.record.publicKey,
		certifiedResourceOwnerScopeHash: hash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: "https://owned-source.invalid",
			delegationHash: hash,
			keys: keyPairs.map((key) => key.record),
			requestKeyId: "platform-request",
			requestPrivateKeyRef: "server-only",
		},
	});
	const source = initialAdmissionSubjectSchema.parse({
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
		reservationIntentHash: hash,
		parentContentHash: hash,
		parentContentRevision: 1,
		executionExpiresAt: Date.now() + 300000,
		contentHash: hash,
		applicationRuntimeSha256: hash,
		reservationId: "reservation",
		originalAdmissionReceiptId: "first",
		originalDeadlineReceiptId: "deadline",
		originalFundingReceiptId: "funding",
	});
	const allocation = executionAllocationRecordSchema.parse({
		id: "allocation",
		issuerId: "source",
		organizationId: "organization",
		projectId: "project",
		trustedBackendOwnerId: "operator",
		taskOwnerId: "owner",
		tenantId: "tenant",
		taskId: "task",
		logicalSandboxId: "logical",
		issuerRevisionAtAdmission: 1,
		issuerKeyRevisionAtAdmission: 1,
		parentContentHash: hash,
		parentContentRevision: 1,
		binding: {
			schemaVersion: 2,
			initial: source,
			logicalSandboxId: "logical",
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
		},
		originalExecutionExpiresAt: source.executionExpiresAt,
		currentAttemptId: "attempt",
		casRevision: 1,
		status: "open",
	});
	let attempt = executionAttemptRecordSchema.parse({
		id: "attempt",
		allocationId: "allocation",
		organizationId: "organization",
		projectId: "project",
		sandboxId: "sandbox-row",
		physicalSandboxId: "_ploy:private-execution:v2:physical",
		epoch: 1,
		bootId: "runner-boot",
		assignedScopeHash: hash,
		requestHash: hash,
		idempotencyKey: "first",
		provider: "boat",
		providerHandle: "recorded-handle",
		active: true,
		casRevision: 2,
		status: "allocating",
		binding: {
			schemaVersion: 2,
			source,
			physicalSandboxId: "_ploy:private-execution:v2:physical",
			assignedScopeHash: hash,
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		},
		journal: {
			schemaVersion: 2,
			chunks: [],
			slots: {
				create: {
					requestHash: hash,
					idempotencyKey: "create",
					state: "committed",
					receiptId: "provider-created",
					completedAt: Date.now(),
				},
			},
		},
	});
	const scope = {
		organizationId: "organization",
		projectId: "project",
		allocationId: "allocation",
	};
	let lost = false;
	let active = false;
	let funded = true;
	let tail = Promise.resolve();
	let lostCommitAck = false;
	let rejectReadyCommit = false;
	let onSource: () => void = () => undefined;
	let onWrite: () => void = () => undefined;
	let onExec: () => void = () => undefined;
	const check = () => {
		if (!active || lost) {
			throw new Error("lost actual lock authority");
		}
	};
	const store: ExecutionLedgerStore = {
		assertAllocationLock: (current) => {
			check();
			if (
				current.organizationId !== scope.organizationId ||
				current.projectId !== scope.projectId ||
				current.allocationId !== scope.allocationId
			) {
				throw new Error("wrong held scope");
			}
		},
		withAllocationLock: async (_scope, run) => {
			const prior = tail;
			let release: (() => void) | undefined;
			tail = new Promise<void>((resolve) => {
				release = resolve;
			});
			await prior;
			active = true;
			try {
				return await run();
			} finally {
				active = false;
				release!();
			}
		},
		issuer: vi.fn(async () => {
			check();
			return structuredClone(issuer);
		}),
		allocation: vi.fn(async () => {
			check();
			return structuredClone(allocation);
		}),
		attempt: vi.fn(async () => {
			check();
			return structuredClone(attempt);
		}),
		reserveInitial: vi.fn(async () => {
			throw new Error("unexpected create");
		}),
		reserveNext: vi.fn(async () => {
			throw new Error("unexpected create");
		}),
		updateAttempt: vi.fn(async (_scope, cas, next) => {
			check();
			if (attempt.casRevision !== cas) {
				throw new Error("stale CAS");
			}
			if (rejectReadyCommit && next.status === "controller-ready") {
				throw new Error("evidence CAS rejected");
			}
			attempt = executionAttemptRecordSchema.parse(structuredClone(next));
			allocation.status = "held";
			if (
				lostCommitAck &&
				next.journal.slots["controller-install"]?.state === "committed"
			) {
				throw new Error("lost commit ACK");
			}
		}),
	};
	const files = new Map<string, string>();
	const runtime = {
		name: "boat" as const,
		inspectState: vi.fn(
			async (_handle: string): Promise<"running" | "unknown"> => "running",
		),
		writeFile: vi.fn(async (_handle: string, path: string, content: string) => {
			files.set(path, content);
			onWrite();
		}),
		exec: vi.fn(
			async (
				_handle: string,
				_command: string,
				_options?: { timeoutMs?: number },
			) => {
				onExec();
				const [, input] = [...files.entries()].find(([path]) =>
					path.endsWith(".controller.json"),
				)!;
				const request = JSON.parse(input) as Record<string, unknown>;
				return {
					exitCode: 0,
					stderr: "",
					stdout: JSON.stringify({
						...request,
						challengeIssuedAt: undefined,
						state: "controller-ready",
						rootBootId: randomUUID(),
						controllerInstanceId: randomUUID(),
						pid: 123,
						processStart: "1234",
						observedAt: Date.now(),
						noAgent: true,
						runtimeCapabilities: {
							bootstrapPinned: false,
							executionControl: false,
							snapshot: false,
							restore: false,
							hostedRecovery: false,
						},
					}),
				};
			},
		),
	};
	const requests: string[] = [];
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const context = {
			backendDeploymentId: issuer.backendDeploymentId,
			organizationId: issuer.organizationId,
			projectId: issuer.projectId,
			trustedBackendOwnerId: issuer.trustedBackendOwnerId,
			backendPrincipalId: issuer.backendPrincipalId,
			allocationIssuerId: issuer.id,
			delegationHash: issuer.publicMetadata.delegationHash,
			keys: issuer.publicMetadata.keys,
		};
		const request = verifyPlatformExecutionProofRequest(
			JSON.parse(String(init?.body)),
			context,
			Date.now(),
		);
		if (request.action !== "initial-admission" || !funded) {
			throw new Error("SOURCE_AUTHORIZATION_INVALID");
		}
		requests.push(request.nonce);
		onSource();
		const now = Date.now();
		return Response.json(
			signExecutionProofResponse(
				{
					version: 2,
					authorityClass: "backend-proof-response",
					issuerId: issuer.id,
					issuerRevision: 1,
					keyId: "backend-response",
					keyRevision: 1,
					registryRevision: 1,
					backendDeploymentId: "deployment",
					purpose: "execution-recovery",
					audience: request.audience,
					nonce: request.nonce,
					requestHash: request.requestHash,
					subjectHash: executionProofSubjectHash(request),
					issuedAt: now,
					expiresAt: request.expiresAt,
					action: "initial-admission",
					subject: request.subject,
					proof: {
						current: true,
						ownerRevision: 1,
						repositoryAuthorizationRevision: 1,
						credentialAuthorizationRevision: 1,
						configurationPolicyRevision: 1,
						reservationId: source.reservationId,
						admissionReceiptId: source.originalAdmissionReceiptId,
						originalExecutionExpiresAt: source.executionExpiresAt,
						parentContentHash: source.parentContentHash,
						parentContentRevision: source.parentContentRevision,
						applicationRuntimeSha256: source.applicationRuntimeSha256,
						credentialBindingHash: hash,
						policyPublicationHash: hash,
						funding: {
							kind: "initial",
							heldSandbox: true,
							heldTurn: false,
							dailyTurnDebit: 0,
							sandboxReservationId: source.reservationId,
							turnReservationId: null,
							policyReceiptId: source.originalFundingReceiptId,
						},
					},
				},
				sourceKey.privateKey,
			),
		);
	});
	const options = {
		store,
		runtime,
		transport,
		loadSigners: vi.fn(async () => ({
			request: signer(requestKey),
			evidence: signer(evidenceKey),
		})),
	};
	const service = new PrivateExecutionControllerService(options);
	return {
		scope,
		allocation,
		issuer,
		options,
		service,
		runtime,
		files,
		requests,
		initial: source,
		attempt: () => attempt,
		setAttempt: (value: ExecutionAttemptRecord) => {
			attempt = value;
		},
		loseLock: () => {
			lost = true;
		},
		reconnect: () => {
			lost = false;
		},
		revokeFunding: () => {
			funded = false;
		},
		onSource: (callback: () => void) => {
			onSource = callback;
		},
		onWrite: (callback: () => void) => {
			onWrite = callback;
		},
		onExec: (callback: () => void) => {
			onExec = callback;
		},
		loseCommitAck: () => {
			lostCommitAck = true;
		},
		rejectReadyCommit: () => {
			rejectReadyCommit = true;
		},
		evidenceKey: evidenceKey.record.publicKey,
		secrets: [
			requestKey.privateKey,
			evidenceKey.privateKey,
			sourceKey.privateKey,
		],
	};
}

describe("actual locked controller-install caller (synthetic authenticated Source, no provider)", () => {
	it("journals intent before fixed IO and persists independently signed assigned evidence once", async () => {
		const f = fixture();
		f.onWrite(() => {
			expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
				"intent",
			);
		});
		const receipt = await f.service.install(f.scope, "attempt");
		const { signature, ...signed } = receipt;
		expect(verifyExecutionSignature(signed, signature, f.evidenceKey)).toBe(
			true,
		);
		expect(f.attempt().journal.controllerReadyEvidence).toEqual(receipt);
		expect(f.attempt().journal.slots["controller-install"]?.evidenceHash).toBe(
			executionCanonicalHash("controller-ready-evidence", receipt),
		);
		expect(f.attempt().status).toBe("controller-ready");
		expect(receipt.subject.executionExpiresAt).toBe(
			f.allocation.originalExecutionExpiresAt,
		);
		expect(f.requests.length).toBeGreaterThanOrEqual(6);
		expect(new Set(f.requests).size).toBe(f.requests.length);
		for (const file of f.files.values()) {
			for (const secret of f.secrets) {
				expect(file).not.toContain(secret);
			}
		}
		const repeated = await f.service.install(f.scope, "attempt");
		expect(repeated).toEqual(receipt);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it("serializes concurrent callers and never re-installs an already committed exact receipt", async () => {
		const f = fixture();
		const [a, b] = await Promise.all([
			f.service.install(f.scope, "attempt"),
			f.service.install(f.scope, "attempt"),
		]);
		expect(a).toEqual(b);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it("PG authority loss during staging cannot dispatch the next private write or root command", async () => {
		const f = fixture();
		f.onWrite(f.loseLock);
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.writeFile).toHaveBeenCalledTimes(1);
		expect(f.runtime.exec).not.toHaveBeenCalled();
		expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
			"intent",
		);
		f.reconnect();
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.writeFile).toHaveBeenCalledTimes(1);
		expect(f.runtime.exec).not.toHaveBeenCalled();
	});
	it("fresh funding revocation after staging holds unknown and prevents root dispatch", async () => {
		const f = fixture();
		f.onWrite(f.revokeFunding);
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().status).toBe("unknown");
		expect(f.runtime.exec).not.toHaveBeenCalled();
		expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
			"unknown",
		);
	});
	it("a lost provider ACK never retries or emits a fabricated signed registration", async () => {
		const f = fixture();
		f.onExec(() => {
			throw new Error("lost provider ACK");
		});
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		expect(f.attempt().status).toBe("unknown");
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it("lost persistence ACK reads the exact committed receipt without another provider action", async () => {
		const f = fixture();
		f.loseCommitAck();
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		const saved = f.attempt().journal.controllerReadyEvidence;
		expect(saved).toBeDefined();
		expect(await f.service.install(f.scope, "attempt")).toEqual(saved);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it("issuer revocation while root observation is in flight prevents signing/committing readiness", async () => {
		const f = fixture();
		f.onExec(() => {
			f.issuer.status = "revoked";
		});
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		expect(f.attempt().status).toBe("unknown");
	});
	it("missing server-only evidence signer fails before intent or provider IO", async () => {
		const f = fixture();
		const service = new PrivateExecutionControllerService({
			...f.options,
			loadSigners: async () => null,
		});
		await expect(service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.slots["controller-install"]).toBeUndefined();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
	});
});

async function ownedPgFixture(checkParentRevision: boolean = false) {
	const url = new URL(process.env.DATABASE_URL ?? "");
	if (
		!["127.0.0.1", "localhost"].includes(url.hostname) ||
		!/^[/]ploytest(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
		url.search ||
		url.hash
	) {
		throw new Error("Owned local fixture required");
	}
	const f = fixture();
	const prefix = `controller-service-${randomUUID()}`;
	const organizationId = `${prefix}-org`,
		projectId = `${prefix}-project`,
		allocationId = `${prefix}-allocation`,
		attemptId = `${prefix}-attempt`,
		issuerId = `${prefix}-issuer`;
	Object.assign(f.scope, { organizationId, projectId, allocationId });
	Object.assign(f.issuer, { id: issuerId, organizationId, projectId });
	for (const key of f.issuer.publicMetadata.keys) {
		Object.assign(key, {
			organizationId,
			projectId,
			...(key.role === "backend-response" ? { issuerId } : {}),
		});
	}
	Object.assign(f.initial, {
		organizationId,
		projectId,
		allocationId,
		attemptId,
		allocationIssuerId: issuerId,
		taskId: `${prefix}-task`,
	});
	Object.assign(f.allocation, {
		id: allocationId,
		issuerId,
		organizationId,
		projectId,
		taskId: f.initial.taskId,
		currentAttemptId: attemptId,
		logicalSandboxId: `${prefix}-logical`,
	});
	f.allocation.binding.initial = structuredClone(f.initial);
	f.allocation.binding.logicalSandboxId = f.allocation.logicalSandboxId;
	const attempt = f.attempt();
	Object.assign(attempt, {
		id: attemptId,
		allocationId,
		organizationId,
		projectId,
		sandboxId: `${prefix}-sandbox`,
		physicalSandboxId: `_ploy:private-execution:v2:${prefix}`,
	});
	attempt.binding.source = structuredClone(f.initial);
	attempt.binding.physicalSandboxId = attempt.physicalSandboxId;
	const cleanup = async () => {
		for (const table of [
			"execution_attempt",
			"execution_allocation",
			"trusted_backend_issuer",
			"sandbox",
			"project",
		]) {
			await pool.query(`DELETE FROM ${table} WHERE organization_id=$1`, [
				organizationId,
			]);
		}
		await pool.query("DELETE FROM organization WHERE id=$1", [organizationId]);
	};
	try {
		await db.insert(tables.organization).values({
			id: organizationId,
			name: "Owned synthetic controller caller fixture",
		});
		await db.insert(tables.project).values({
			id: projectId,
			organizationId,
			name: "Controller caller",
			deploymentUrl: `${prefix}.example.test`,
		});
		await db.insert(tables.trustedBackendIssuer).values(f.issuer);
		const reserved = executionAttemptRecordSchema.parse({
			...attempt,
			status: "reserved",
			casRevision: 1,
			providerHandle: null,
			journal: { schemaVersion: 2, slots: {}, chunks: [] },
		});
		if (checkParentRevision) {
			const invalid = executionAttemptRecordSchema.parse({
				...reserved,
				binding: {
					...reserved.binding,
					source: {
						...reserved.binding.source,
						parentContentRevision:
							reserved.binding.source.parentContentRevision + 1,
					},
				},
			});
			await expect(
				persistedStore.withAllocationLock(f.scope, () =>
					persistedStore.reserveInitial(f.allocation, invalid, {
						image: "fixture",
						volumeName: "fixture",
					}),
				),
			).rejects.toThrow();
			expect(await persistedStore.allocation(f.scope)).toBeNull();
			expect(await persistedStore.attempt(f.scope, invalid.id)).toBeNull();
		}
		await persistedStore.withAllocationLock(f.scope, async () => {
			await persistedStore.reserveInitial(f.allocation, reserved, {
				image: "fixture",
				volumeName: "fixture",
			});
			await persistedStore.updateAttempt(f.scope, 1, attempt);
		});
		const service = new PrivateExecutionControllerService({
			...f.options,
			store: persistedStore,
		});
		return { ...f, service, cleanup, attemptId, organizationId };
	} catch (error) {
		await cleanup();
		throw error;
	}
}

describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual owned PG controller caller and lost-lock fence (no provider)",
	() => {
		it("persists/reloads the exact signed registration and rejects clearing it through the real store", async () => {
			const f = await ownedPgFixture();
			try {
				const evidence = await f.service.install(f.scope, f.attemptId);
				const current = (await persistedStore.attempt(f.scope, f.attemptId))!;
				expect(current.journal.controllerReadyEvidence).toEqual(evidence);
				expect(await f.service.install(f.scope, f.attemptId)).toEqual(evidence);
				expect(f.runtime.exec).toHaveBeenCalledTimes(1);
				const cleared = executionAttemptRecordSchema.parse({
					...current,
					casRevision: current.casRevision + 1,
					journal: { ...current.journal, controllerReadyEvidence: undefined },
				});
				await expect(
					persistedStore.withAllocationLock(f.scope, () =>
						persistedStore.updateAttempt(f.scope, current.casRevision, cleared),
					),
				).rejects.toThrow();
				expect(
					(await persistedStore.attempt(f.scope, f.attemptId))!.journal
						.controllerReadyEvidence,
				).toEqual(evidence);
			} finally {
				await f.cleanup();
			}
		}, 30000);
		it("actual pg_terminate_backend after first private file write prevents installer dispatch and retains durable intent", async () => {
			const f = await ownedPgFixture();
			let lockedPid: number | undefined;
			const capture: Parameters<typeof pool.on>[1] = (client) => {
				const pid = (client as unknown as { processID: unknown }).processID;
				if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
					throw new Error("Missing actual lock connection PID");
				}
				lockedPid = pid;
				pool.removeListener("acquire", capture);
			};
			const write = f.runtime.writeFile.getMockImplementation()!;
			try {
				pool.on("acquire", capture);
				f.runtime.writeFile.mockImplementation(
					async (handle, path, content) => {
						await write(handle, path, content);
						if (!lockedPid) {
							throw new Error("Missing actual lock connection");
						}
						await pool.query("SELECT pg_terminate_backend($1)", [lockedPid]);
					},
				);
				await expect(f.service.install(f.scope, f.attemptId)).rejects.toThrow();
				expect(f.runtime.writeFile).toHaveBeenCalledTimes(1);
				expect(f.runtime.exec).not.toHaveBeenCalled();
				expect(
					(await persistedStore.attempt(f.scope, f.attemptId))!.journal.slots[
						"controller-install"
					]?.state,
				).toBe("intent");
				await expect(f.service.install(f.scope, f.attemptId)).rejects.toThrow();
				expect(f.runtime.writeFile).toHaveBeenCalledTimes(1);
				expect(f.runtime.exec).not.toHaveBeenCalled();
			} finally {
				pool.removeListener("acquire", capture);
				await f.cleanup();
			}
		}, 30000);
	},
);

it("failed evidence CAS after the installer holds unknown and cannot replay the physical operation", async () => {
	const f = fixture();
	f.rejectReadyCommit();
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
	expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
		"unknown",
	);
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.exec).toHaveBeenCalledTimes(1);
});
it("committed evidence is not a cached admission after funding or issuer revocation", async () => {
	for (const revoke of ["funding", "issuer"]) {
		const f = fixture();
		const evidence = await f.service.install(f.scope, "attempt");
		if (revoke === "funding") {
			f.revokeFunding();
		} else {
			f.issuer.status = "revoked";
		}
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toEqual(evidence);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	}
});
it("even a signed Source proof cannot change the allocation's original owner binding", async () => {
	const f = fixture();
	f.attempt().binding.source.taskOwnerId = "different-owner";
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.attempt().journal.slots["controller-install"]).toBeUndefined();
});
it("requires a committed physical create RECEIPT, not a boolean stage label", async () => {
	const f = fixture();
	f.attempt().journal.slots.create!.receiptId = undefined;
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.attempt().journal.slots["controller-install"]).toBeUndefined();
});
async function actualPgLossAtFinalStagingBoundary() {
	const f = await ownedPgFixture();
	let lockedPid: number | undefined;
	const capture: Parameters<typeof pool.on>[1] = (client) => {
		const pid = (client as unknown as { processID: unknown }).processID;
		if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
			throw new Error("Missing actual lock PID");
		}
		lockedPid = pid;
		pool.removeListener("acquire", capture);
	};
	const write = f.runtime.writeFile.getMockImplementation()!;
	try {
		pool.on("acquire", capture);
		f.runtime.writeFile.mockImplementation(async (handle, path, content) => {
			await write(handle, path, content);
			if (f.runtime.writeFile.mock.calls.length === 2) {
				if (!lockedPid) {
					throw new Error("Missing actual lock PID");
				}
				await pool.query("SELECT pg_terminate_backend($1)", [lockedPid]);
			}
		});
		await expect(f.service.install(f.scope, f.attemptId)).rejects.toThrow();
		expect(f.runtime.writeFile).toHaveBeenCalledTimes(2);
		expect(f.runtime.exec).not.toHaveBeenCalled();
		expect(
			(await persistedStore.attempt(f.scope, f.attemptId))!.journal.slots[
				"controller-install"
			]?.state,
		).toBe("intent");
		await expect(f.service.install(f.scope, f.attemptId)).rejects.toThrow();
		expect(f.runtime.writeFile).toHaveBeenCalledTimes(2);
		expect(f.runtime.exec).not.toHaveBeenCalled();
	} finally {
		pool.removeListener("acquire", capture);
		await f.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual PG loss at final staging-to-exec boundary blocks ALL installer dispatch",
	actualPgLossAtFinalStagingBoundary,
	30000,
);

async function actualFactoryComposition() {
	const f = await ownedPgFixture();
	const signers = await f.options.loadSigners();
	try {
		vi.stubEnv(
			"PLOY_EXECUTION_REQUEST_SIGNERS_JSON",
			JSON.stringify({
				[f.issuer.publicMetadata.requestPrivateKeyRef]:
					signers.request.privateKey,
			}),
		);
		vi.stubEnv("PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON", "");
		vi.stubGlobal("fetch", f.options.transport);
		// The factory uses the real persisted store and server-only signer loader;
		// only its provider IO port and Source HTTP response are synthetic.
		const service = createPrivatePlatformExecutionControllerService(
			f.runtime as unknown as BoatRuntime,
		);
		await expect(service.install(f.scope, f.attemptId)).rejects.toThrow();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(
			(await persistedStore.attempt(f.scope, f.attemptId))!.journal.slots[
				"controller-install"
			],
		).toBeUndefined();
		vi.stubEnv(
			"PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON",
			JSON.stringify({
				[`${signers.evidence.issuerId}:${signers.evidence.keyId}:${signers.evidence.keyRevision}`]:
					signers.evidence.privateKey,
			}),
		);
		const evidence = await service.install(f.scope, f.attemptId);
		expect(
			(await persistedStore.attempt(f.scope, f.attemptId))!.journal
				.controllerReadyEvidence,
		).toEqual(evidence);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		for (const content of f.files.values()) {
			for (const secret of f.secrets) {
				expect(content).not.toContain(secret);
			}
		}
	} finally {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		await f.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual factory composes the real store/server-only signer lookup and fails closed without an evidence key",
	actualFactoryComposition,
	30000,
);

it("a valid fresh Source proof cannot replace the immutable allocation parent revision before ANY IO", async () => {
	const f = fixture();
	const prior = f.attempt();
	const revision = prior.binding.source.parentContentRevision + 1;
	f.initial.parentContentRevision = revision;
	f.setAttempt(
		executionAttemptRecordSchema.parse({
			...prior,
			binding: {
				...prior.binding,
				source: { ...prior.binding.source, parentContentRevision: revision },
			},
		}),
	);
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.runtime.writeFile).not.toHaveBeenCalled();
	expect(f.runtime.exec).not.toHaveBeenCalled();
	expect(f.attempt().journal.slots["controller-install"]).toBeUndefined();
});

it("admissionTTL denies Source grant expiry during post-proof reads before ANY IO", async () => {
	const f = fixture();
	let wall = Date.now();
	let advanced = 0;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	const readAttempt = f.options.store.attempt;
	f.options.store.attempt = vi.fn(
		async (...args: Parameters<typeof readAttempt>) => {
			const row = await readAttempt(...args);
			if (f.requests.length > advanced) {
				advanced = f.requests.length;
				wall += 31000;
			}
			return row;
		},
	);
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
	} finally {
		clock.mockRestore();
	}
});

it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual store rejects an individually-valid attempt parent revision mismatch before reserving any metadata",
	async () => {
		const f = await ownedPgFixture(true);
		try {
			expect(f.runtime.exec).not.toHaveBeenCalled();
			expect(f.requests).toHaveLength(0);
		} finally {
			await f.cleanup();
		}
	},
	30000,
);
it("admissionTTL expiry during the installer returns unknown, never signs readiness or refreshes by replay", async () => {
	const f = fixture();
	let wall = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	f.onExec(() => {
		wall += 31000;
	});
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
			"unknown",
		);
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
	}
});
it("admissionTTL expiry during final issuer lookup denies readiness signing", async () => {
	const f = fixture();
	let wall = Date.now();
	let afterInstaller = false;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	f.onExec(() => {
		afterInstaller = true;
	});
	const issuer = f.options.store.issuer;
	f.options.store.issuer = vi.fn(async (...args: Parameters<typeof issuer>) => {
		const row = await issuer(...args);
		if (afterInstaller && f.requests.length >= 6) {
			wall += 31000;
		}
		return row;
	});
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
	}
});
it("admissionTTL expiry at the evidence CAS fence cannot commit readiness", async () => {
	const f = fixture();
	let wall = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	const update = f.options.store.updateAttempt;
	f.options.store.updateAttempt = vi.fn(
		async (scope, cas, next, assertFresh) => {
			if (next.status === "controller-ready") {
				wall += 31000;
			}
			assertFresh?.();
			await update(scope, cas, next, assertFresh);
		},
	);
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
			"unknown",
		);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
	}
});

async function admissionExpiresAtSignerRead() {
	const f = fixture();
	let wall = Date.now();
	let afterInstaller = false;
	let issuerReads = 0;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	f.onExec(() => {
		afterInstaller = true;
	});
	const issuer = f.options.store.issuer;
	f.options.store.issuer = vi.fn(async (...args: Parameters<typeof issuer>) => {
		const row = await issuer(...args);
		if (afterInstaller && f.requests.length >= 6 && ++issuerReads === 2) {
			wall += 31000;
		}
		return row;
	});
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(issuerReads).toBe(2);
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
	}
}
it(
	"signerReadTTL expires AFTER the completed final proof and before signing readiness",
	admissionExpiresAtSignerRead,
);
async function admissionExpiresAcrossUnlock() {
	const f = fixture();
	const evidence = await f.service.install(f.scope, "attempt");
	let wall = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall);
	const lock = f.options.store.withAllocationLock;
	f.options.store.withAllocationLock = async (scope, run) => {
		const value = await lock(scope, run);
		wall += 31000;
		return value;
	};
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.controllerReadyEvidence).toEqual(evidence);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
	}
}
it(
	"replayReturnTTL cannot return cached readiness after an awaited lock release burns the proof lease",
	admissionExpiresAcrossUnlock,
);
async function monotonicAdmissionExpiry() {
	const f = fixture();
	const wall = Date.now();
	let elapsed = 100;
	let advanced = 0;
	const clock = vi.spyOn(Date, "now").mockReturnValue(wall);
	const monotonic = vi
		.spyOn(performance, "now")
		.mockImplementation(() => elapsed);
	const read = f.options.store.attempt;
	f.options.store.attempt = vi.fn(async (...args: Parameters<typeof read>) => {
		const row = await read(...args);
		if (f.requests.length > advanced) {
			advanced = f.requests.length;
			elapsed += 31000;
		}
		return row;
	});
	try {
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
	} finally {
		monotonic.mockRestore();
		clock.mockRestore();
	}
}
it(
	"monotonicTTL rejects post-proof elapsed time even when the wall clock is frozen",
	monotonicAdmissionExpiry,
);
async function actualPgAdmissionFenceRollback() {
	const f = await ownedPgFixture();
	try {
		await f.service.install(f.scope, f.attemptId);
		const before = (await persistedStore.attempt(f.scope, f.attemptId))!;
		const next = executionAttemptRecordSchema.parse({
			...before,
			casRevision: before.casRevision + 1,
		});
		let checks = 0;
		await expect(
			persistedStore.withAllocationLock(f.scope, () =>
				persistedStore.updateAttempt(f.scope, before.casRevision, next, () => {
					if (++checks >= 3) {
						throw new Error("SOURCE_ADMISSION_EXPIRED_AFTER_READ");
					}
				}),
			),
		).rejects.toThrow("SOURCE_ADMISSION_EXPIRED_AFTER_READ");
		expect(checks).toBe(3);
		expect(
			(await persistedStore.attempt(f.scope, f.attemptId))!.casRevision,
		).toBe(before.casRevision);
		expect(
			(await persistedStore.attempt(f.scope, f.attemptId))!.journal
				.controllerReadyEvidence,
		).toEqual(before.journal.controllerReadyEvidence);
	} finally {
		await f.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual PG evidence CAS rechecks the admission lease after awaited reads and rolls back expiry",
	actualPgAdmissionFenceRollback,
	30000,
);

async function lostLockAfterFinalRead() {
	const f = fixture();
	const read = f.options.store.attempt;
	f.options.store.attempt = vi.fn(async (...args: Parameters<typeof read>) => {
		const row = await read(...args);
		if (f.requests.length === 5) {
			f.loseLock();
		}
		return row;
	});
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.writeFile).toHaveBeenCalledTimes(2);
	expect(f.runtime.exec).not.toHaveBeenCalled();
	expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
}
it(
	"syncLockFence blocks Root exec when the final awaited row arrives with known lock loss",
	lostLockAfterFinalRead,
);

async function lostLockInMethodLookup() {
	const f = fixture();
	const execute = f.runtime.exec;
	Object.defineProperty(f.runtime, "exec", {
		configurable: true,
		get: () => {
			f.loseLock();
			return execute;
		},
	});
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.writeFile).toHaveBeenCalledTimes(2);
	expect(execute).not.toHaveBeenCalled();
}
it(
	"syncLockFence rechecks actual authority AFTER the runtime method lookup",
	lostLockInMethodLookup,
);
it("an effect caller denies a persistence-only store with no actual synchronous lock authority", async () => {
	const f = fixture();
	delete f.options.store.assertAllocationLock;
	await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.runtime.exec).not.toHaveBeenCalled();
});
async function actualPgErrorAfterFinalRead() {
	for (const event of ["error", "end"] as const) {
		const f = await ownedPgFixture();
		let emitLoss: (() => void) | undefined;
		let emitted = false;
		const capture: Parameters<typeof pool.on>[1] = (client) => {
			emitLoss = () => {
				if (event === "error") {
					client.emit("error", new Error("OWNED_FIXTURE_POST_READ_LOSS"));
				} else {
					client.emit("end");
				}
			};
			pool.removeListener("acquire", capture);
		};
		const store: ExecutionLedgerStore = {
			...persistedStore,
			attempt: async (scope, attemptId) => {
				const row = await persistedStore.attempt(scope, attemptId);
				// Deliberately AFTER the real DAO's post-query check: only the sync use-site fence can catch this.
				if (!emitted && f.requests.length === 5) {
					if (!emitLoss) {
						throw new Error("Missing captured actual PG client");
					}
					emitted = true;
					emitLoss();
				}
				return row;
			},
		};
		const service = new PrivateExecutionControllerService({
			...f.options,
			store,
		});
		try {
			pool.on("acquire", capture);
			await expect(service.install(f.scope, f.attemptId)).rejects.toThrow();
			expect(emitted).toBe(true);
			expect(f.runtime.writeFile).toHaveBeenCalledTimes(2);
			expect(f.runtime.exec).not.toHaveBeenCalled();
			expect(
				(await persistedStore.attempt(f.scope, f.attemptId))!.journal.slots[
					"controller-install"
				]?.state,
			).toBe("intent");
			await expect(service.install(f.scope, f.attemptId)).rejects.toThrow();
			expect(f.runtime.exec).not.toHaveBeenCalled();
		} finally {
			pool.removeListener("acquire", capture);
			await f.cleanup();
		}
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual captured PG error/end AFTER the final DAO read blocks privileged dispatch",
	actualPgErrorAfterFinalRead,
	30000,
);
async function actualScopeFenceCannotMove() {
	const f = await ownedPgFixture();
	const scope = { ...f.scope };
	try {
		await persistedStore.withAllocationLock(scope, async () => {
			persistedStore.assertAllocationLock!(f.scope);
			scope.allocationId = "different-allocation";
			expect(() => persistedStore.assertAllocationLock!(scope)).toThrow();
			persistedStore.assertAllocationLock!(f.scope);
		});
		expect(() => persistedStore.assertAllocationLock!(f.scope)).toThrow();
	} finally {
		await f.cleanup();
	}
}
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"actual synchronous lock authority is scope-bound, immutable and unavailable after release",
	actualScopeFenceCannotMove,
	30000,
);
