import {
	createHash,
	randomBytes,
	randomUUID,
	createPrivateKey,
	createPublicKey,
} from "node:crypto";
import { readFileSync } from "node:fs";

import { BoatApi, Configuration } from "@boatdev/sdk";
import { expect, vi } from "vitest";

import {
	boatRecipeProvenance,
	planBoatSetupRecipe,
	sha256,
} from "@/boat-recipe.js";
import * as boat from "@/boat-runtime.js";
import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "@/execution-controller-install.js";
import { createPrivateExecutionInitialLifecycleService } from "@/execution-initial-lifecycle-service.js";
import { executionInitialSupervisorSha256 } from "@/execution-initial-supervisor.js";
import { executionLedgerStore as store } from "@/execution-ledger-store.js";

import {
	db,
	pool,
	tables,
	DeploymentStatus,
	OrganizationRole,
	RepositoryProvider,
} from "@meetploy/db";
import { readResourceOwnerDatabaseSnapshot } from "@meetploy/db/resource-owner-scope";
import {
	deriveInitialExecutionAdmission,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	executionCanonicalHash,
	executionProofSubjectHash,
	executionSignedBytes,
	signExecutionProofResponse,
	trustedExecutionIssuerSchema,
	verifyPlatformExecutionProofRequest,
	executionInitialAdmissionDescriptorSchema,
	executionRegistrationPublicTrustSchema,
	parseExecutionJson,
} from "@meetploy/sandbox-core";
import {
	executionInitialLifecycleRequestHash,
	signExecutionInitialLifecycleRequest,
	verifyExecutionInitialLifecycleResponse,
	executionInitialLifecycleConfigSchema,
	executionInitialLifecycleSelectorSchema,
	verifyExecutionInitialLifecycleRequest,
} from "@meetploy/sandbox-core/initial-lifecycle";
import {
	executionInitialStateRequestHash,
	signExecutionInitialStateResponse,
} from "@meetploy/sandbox-core/initial-state";
import {
	assertCurrentResourceOwnerIssuer,
	resourceOwnerCertificationHash,
	resourceOwnerGrantSchema,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";

import {
	assertInitialHostPgEnvironment,
	verifyInitialHostPgIdentity,
} from "./execution-initial-host-target.fixture.js";

import type { BoatRecipeState, BoatSetupRecipe } from "@/boat-recipe.js";
import type {
	ExecutionInitialAdmissionDescriptor,
	ExecutionRegistrationPublicTrust,
	TrustedExecutionIssuer,
} from "@meetploy/sandbox-core";
import type {
	ExecutionInitialLifecycleRequest,
	ExecutionInitialLifecycleConfig,
	ExecutionInitialLifecycleSelector,
	ExecutionInitialLifecycleExpected,
} from "@meetploy/sandbox-core/initial-lifecycle";

export function assertInitialHostPgTargets() {
	assertInitialHostPgEnvironment();
}

/** PUBLIC SYNTHETIC keys/Source/provider only. Ledger, advisory locks and closed service are real. */
export async function initialHostPgFixture(
	material?: InitialHostPgMaterial,
	options: InitialHostPgOptions = {},
) {
	assertInitialHostPgTargets();
	await verifyInitialHostPgIdentity((sql) => pool.query(sql));
	const base = material
			? {
					derived: deriveInitialExecutionAdmission(material.descriptor),
					trust: executionRegistrationPublicTrustSchema.parse(material.trust),
					authorization: material.authorization,
					config: executionInitialLifecycleConfigSchema.parse(
						parseExecutionJson(material.configBytes),
					),
					initialAgentHash: material.initialAgentHash,
					backendPrivate: material.backendPrivate,
					platformPrivate: material.platformPrivate,
					evidencePrivate: material.evidencePrivate,
				}
			: publicInitialHostMaterial(),
		prefix = `initial-host-${randomUUID()}`;
	const ownerUserId = `${prefix}-owner`,
		ownerMembershipId = `${prefix}-membership`,
		repositoryId = `${prefix}-repository`,
		nativeAccountId = `${prefix}-native-account`;
	if (!material) {
		base.config.apiUrl = `https://${prefix}.initial-host.invalid`;
	}
	const descriptor = structuredClone(base.derived.descriptor);
	if (!material) {
		Object.assign(descriptor.enrollment, {
			organizationId: `${prefix}-org`,
			projectId: `${prefix}-project`,
			allocationIssuerId: `${prefix}-issuer`,
		});
		Object.assign(descriptor.enrollment.backendResponseSigner, {
			issuerId: descriptor.enrollment.allocationIssuerId,
			keyId: "PUBLIC-backend",
			issuerRevisionAtAdmission: 1,
			keyRevisionAtAdmission: 1,
			registryRevisionAtAdmission: 1,
		});
		Object.assign(descriptor.actor, {
			taskId: `${prefix}-task`,
			attemptId: `${prefix}-attempt`,
			logicalSandboxId: `${prefix}-logical`,
		});
		descriptor.funding.taskId = descriptor.actor.taskId;
		descriptor.admissionRecordId = `${prefix}-admission`;
		descriptor.original.executionExpiresAt = Date.now() + 300000;
	}
	const derived = deriveInitialExecutionAdmission(descriptor),
		s = derived.subject;
	const initialDescriptorHash = executionCanonicalHash(
		"execution-initial-descriptor",
		derived.descriptor,
	);
	const initial = material
		? executionInitialLifecycleSelectorSchema.parse(material.initial)
		: {
				subject: { ...s, epoch: 1 as const },
				registrationReceiptId: s.originalAdmissionReceiptId,
				initialDescriptorHash,
				startId: executionCanonicalHash("execution-initial-lifecycle", {
					initialDescriptorHash,
				}),
			};
	const { backendResponseSigner: _signer, ...project } =
		derived.descriptor.enrollment;
	expect(initial.subject).toEqual({ ...s, epoch: 1 });
	expect(initial.initialDescriptorHash).toBe(initialDescriptorHash);
	expect(initial.registrationReceiptId).toBe(s.originalAdmissionReceiptId);
	const trust = material
		? base.trust
		: {
				...project,
				keys: base.trust.keys.map((key) => ({
					...key,
					organizationId: s.organizationId,
					projectId: s.projectId,
					...(key.role === "backend-response"
						? { issuerId: s.allocationIssuerId }
						: {}),
				})),
			};
	const sourceKey = trust.keys.find(
		(key) =>
			key.role === "backend-response" &&
			key.status === "active" &&
			key.keyId === descriptor.enrollment.backendResponseSigner.keyId &&
			key.issuerId === s.allocationIssuerId,
	)!;
	const platformKey = trust.keys.find(
		(key) => key.role === "platform-request" && key.status === "active",
	)!;
	const evidenceKey = trust.keys.find(
		(key) => key.role === "controller-evidence" && key.status === "active",
	)!;
	const { keys: _keys, ...trustedProject } = trust;
	expect(trustedProject).toEqual(project);
	let issuer: TrustedExecutionIssuer;
	const authorization = material
		? base.authorization
		: {
				...base.authorization,
				policyPublicationHash: descriptor.policy.policyPublicationHash,
				configurationPolicyRevision:
					descriptor.policy.configurationPolicyRevision,
			};
	const config = material
		? base.config
		: {
				...base.config,
				taskId: s.taskId,
				initialExecution: {
					...base.config.initialExecution,
					taskId: s.taskId,
					attemptId: s.attemptId,
					bootId: s.bootId,
					conversationId: s.conversationId,
					executionExpiresAt: s.executionExpiresAt,
				},
			};
	expect(executionCanonicalHash("initial-agent", config.agent)).toBe(
		base.initialAgentHash,
	);
	const configBytes =
			material?.configBytes ?? executionSignedBytes(config).toString("utf8"),
		configSha256 = createHash("sha256").update(configBytes).digest("hex"),
		configByteLength = Buffer.byteLength(configBytes);
	const scope = {
		organizationId: s.organizationId,
		projectId: s.projectId,
		allocationId: s.allocationId,
	};
	const physical = `_ploy:private-execution:v2:${randomUUID()}`,
		assignedScopeHash = executionCanonicalHash("assigned-execution-scope", {
			initial: s,
			physical,
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		});
	const allocation = executionAllocationRecordSchema.parse({
		id: s.allocationId,
		issuerId: s.allocationIssuerId,
		organizationId: s.organizationId,
		projectId: s.projectId,
		trustedBackendOwnerId: s.trustedBackendOwnerId,
		taskOwnerId: s.taskOwnerId,
		tenantId: s.tenantId,
		taskId: s.taskId,
		logicalSandboxId: descriptor.actor.logicalSandboxId,
		issuerRevisionAtAdmission:
			descriptor.enrollment.backendResponseSigner.issuerRevisionAtAdmission,
		issuerKeyRevisionAtAdmission:
			descriptor.enrollment.backendResponseSigner.keyRevisionAtAdmission,
		parentContentHash: s.parentContentHash,
		parentContentRevision: s.parentContentRevision,
		binding: {
			schemaVersion: 2,
			initial: s,
			logicalSandboxId: descriptor.actor.logicalSandboxId,
			issuerRevisionAtAdmission:
				descriptor.enrollment.backendResponseSigner.issuerRevisionAtAdmission,
			issuerKeyRevisionAtAdmission:
				descriptor.enrollment.backendResponseSigner.keyRevisionAtAdmission,
		},
		originalExecutionExpiresAt: s.executionExpiresAt,
		currentAttemptId: s.attemptId,
		casRevision: 1,
		status: "open",
	});
	const reserved = executionAttemptRecordSchema.parse({
		id: s.attemptId,
		allocationId: s.allocationId,
		organizationId: s.organizationId,
		projectId: s.projectId,
		sandboxId: `${prefix}-sandbox`,
		physicalSandboxId: physical,
		epoch: 1,
		bootId: s.bootId,
		assignedScopeHash,
		requestHash: executionCanonicalHash(
			"initial-registration-content",
			descriptor,
		),
		idempotencyKey: s.originalAdmissionReceiptId,
		provider: "boat",
		providerHandle: null,
		active: true,
		casRevision: 1,
		status: "reserved",
		binding: {
			schemaVersion: 2,
			source: s,
			physicalSandboxId: physical,
			assignedScopeHash,
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		},
		journal: { schemaVersion: 2, slots: {}, chunks: [] },
	});
	const oldEnv = { ...process.env };
	const approvedRecipeOperation = options.approvedRecipeOperation
		? approvedInitialHostRecipeOperation(scope, `${prefix}-recipe`)
		: undefined;
	const managedRecipeHash =
		approvedRecipeOperation?.provenance.recipeHash ??
		`sha256:${executionCanonicalHash("initial-host-synthetic-owned-recipe", scope)}`;
	const { publicKey: platformPublicKey, ...platformIdentity } = platformKey;
	const recipe = {
		provider: "boat",
		providerOrg: "PUBLIC-initial-host",
		template: `ploy-project-${managedRecipeHash.slice(7, 55)}`,
		snapshotId: "PUBLIC-snapshot",
		machineType: "large",
		platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		policyPublicationHash: descriptor.policy.policyPublicationHash,
		configurationPolicyRevision: descriptor.policy.configurationPolicyRevision,
	};
	Object.assign(process.env, {
		BOAT_ORG: recipe.providerOrg,
		BOAT_API_KEY: "PUBLIC-unused",
		BOAT_BASE_URL: "https://provider.invalid",
		BOAT_TEMPLATE: "",
		BOAT_TEMPLATE_SNAPSHOT_ID: "",
		PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON: JSON.stringify({
			version: 1,
			bindings: [
				{
					bindingId: `${prefix}-request-binding`,
					bindingRevision: 1,
					requestPrivateKeyRef: "PUBLIC-initial-host",
					scope: {
						organizationId: s.organizationId,
						projectId: s.projectId,
						trustedBackendOwnerId: s.trustedBackendOwnerId,
						backendPrincipalId: s.backendPrincipalId,
						backendDeploymentId: project.backendDeploymentId,
					},
					key: {
						...platformIdentity,
						publicKeySha256: createHash("sha256")
							.update(
								createPublicKey(platformPublicKey).export({
									type: "spki",
									format: "der",
								}),
							)
							.digest("hex"),
					},
				},
			],
		}),
		PLOY_EXECUTION_REQUEST_SIGNERS_JSON: JSON.stringify({
			"PUBLIC-initial-host": base.platformPrivate,
		}),
		PLOY_EXECUTION_CONTROLLER_SIGNERS_JSON: JSON.stringify({
			[`${evidenceKey.issuerId}:${evidenceKey.keyId}:${evidenceKey.keyRevision}`]:
				base.evidencePrivate,
		}),
		PLOY_EXECUTION_CONTROLLER_RECIPES_JSON: JSON.stringify({
			[project.backendDeploymentId]: recipe,
		}),
	});
	let startRequest: ExecutionInitialLifecycleRequest | undefined;
	function request(
		action: "provision" | "start" | "read" | "stop",
		preStart = false,
	) {
		if (action === "start" && startRequest) {
			return startRequest;
		}
		const issuedAt = Date.now(),
			header = {
				version: 1,
				authorityClass: "backend-initial-lifecycle-request",
				purpose: "execution-initial",
				audience: "ploy:execution-initial:v1",
				issuerRevision: sourceKey.issuerRevision,
				keyId: sourceKey.keyId,
				keyRevision: sourceKey.keyRevision,
				registryRevision: sourceKey.registryRevision,
				project,
				issuerId: s.allocationIssuerId,
				nonce: randomBytes(32).toString("base64url"),
				issuedAt,
				expiresAt: issuedAt + (action === "read" ? 3000 : 30000),
			};
		const value = signExecutionInitialLifecycleRequest(
			{
				...header,
				action,
				initial,
				...(action === "provision"
					? { descriptor: derived.descriptor, authorization }
					: action === "start"
						? {
								authorization,
								initialAgentHash: base.initialAgentHash,
								configSha256,
								configByteLength,
							}
						: {
								originalStartCommitment: preStart
									? null
									: {
											requestHash: executionInitialLifecycleRequestHash(
												request("start"),
											),
											configSha256,
											configByteLength,
										},
							}),
			},
			base.backendPrivate,
		);
		if (action === "start") {
			startRequest = value;
		}
		return value;
	}
	const handle = "bx_PUBLICinitial",
		deletionId = `${prefix}-delete`,
		calls: { method: string; path: string; body: string }[] = [],
		files = new Map<string, string>();
	const state = {
		denied: false,
		failConfig: false,
		deletionTarget: handle,
		deletionOperation: deletionId,
		deletionStatus: "completed",
		beforeProvider: async (_path: string) => {},
		afterReserve: async () => {},
		onSource: async (_intent: string) => {},
		sourceCalls: 0,
		snapshotSourceSandboxId: undefined as string | undefined,
	};
	const read = () => store.attempt(scope, s.attemptId);
	const independent = async () => {
		const result = await pool.query<{
			journal: NonNullable<Awaited<ReturnType<typeof read>>>["journal"];
			status: string;
			active: boolean;
		}>(
			"SELECT journal,status,active FROM execution_attempt WHERE id=$1 AND organization_id=$2",
			[s.attemptId, s.organizationId],
		);
		return result.rows[0];
	};
	function assertPersistedStart(
		stored: ExecutionInitialLifecycleRequest | undefined,
	) {
		if (!material) {
			expect(stored).toEqual(request("start"));
			return;
		}
		expect(stored?.action).toBe("start");
		if (!stored) {
			throw Error("Actual Source START intent was not persisted");
		}
		verifyExecutionInitialLifecycleRequest(stored, {
			trust,
			now: stored.issuedAt,
			initial,
			authorization,
			initialAgentHash: material.initialAgentHash,
		});
		if (stored.action === "start") {
			expect(stored.configSha256).toBe(configSha256);
			expect(stored.configByteLength).toBe(configByteLength);
		}
	}
	const transport: typeof fetch = async (input, init) => {
		const url = new URL(String(input)),
			method = init?.method ?? "GET",
			path = url.pathname;
		await state.beforeProvider(path);
		calls.push({ method, path, body: String(init?.body ?? "") });
		const body = init?.body ? JSON.parse(String(init.body)) : {};
		// Current native preflight observes ownership before any lifecycle intent.
		// Retain these reads in calls; only effect paths require a durable intent.
		if (path === "/me" && method === "GET") {
			return Response.json({
				ok: true,
				user: {
					id: nativeAccountId,
					accountStatus: "active",
					suspended: false,
					closed: false,
				},
			});
		}
		if (path === "/orgs" && method === "GET") {
			return Response.json({
				ok: true,
				orgs: [
					{
						id: recipe.providerOrg,
						name: recipe.providerOrg,
						type: "org",
						role: "owner",
						active: true,
					},
				],
			});
		}
		if (path.startsWith("/named-snapshots/") && method === "GET") {
			expect(decodeURIComponent(path.slice("/named-snapshots/".length))).toBe(
				recipe.template,
			);
			return Response.json({
				ok: true,
				snapshot: {
					name: recipe.template,
					status: "ready",
					snapshotId: recipe.snapshotId,
					...(state.snapshotSourceSandboxId === undefined
						? {}
						: { sourceSandboxId: state.snapshotSourceSandboxId }),
				},
			});
		}
		const saved = await independent();
		if (material) {
			const stored = saved.journal.initialLifecycle?.provision.request;
			expect(stored?.action).toBe("provision");
			if (!stored) {
				throw Error("Actual Source PROVISION intent was not persisted");
			}
			verifyExecutionInitialLifecycleRequest(stored, {
				trust,
				now: stored.issuedAt,
				initial,
				authorization,
			});
		} else {
			expect(saved.journal.initialLifecycle?.provision.request.nonce).toBe(
				provision.nonce,
			);
		}
		if (path === "/sandboxes" && method === "POST") {
			expect(saved.journal.initialLifecycle?.provision.state).toBe("intent");
			expect(saved.journal.slots.create?.state).toBe("intent");
			expect(body.env).toEqual({});
			expect(body.noEnv).toBe(true);
			return Response.json({ sandbox: { id: handle, state: "running" } });
		}
		if (path === `/sandboxes/${handle}` && method === "GET") {
			return Response.json({
				ok: true,
				sandbox: {
					id: handle,
					state: "running",
					team: { id: recipe.providerOrg, name: recipe.providerOrg },
					createdById: nativeAccountId,
				},
			});
		}
		if (path.endsWith("/files") && method === "PUT") {
			files.set(body.path, body.content);
			if (body.path.startsWith("/home/user/.ploy-phantom-staging/")) {
				assertPersistedStart(saved.journal.initialLifecycle?.start?.request);
				expect(body.content).toBe(configBytes);
				expect(saved.journal.initialLifecycle?.start?.state).toBe("reserved");
				if (state.failConfig) {
					return Response.json(
						{
							code: "sandbox_direct_failed",
							error: { details: { retryable: true } },
						},
						{ status: 502 },
					);
				}
			}
			return Response.json({
				ok: true,
				success: true,
				type: "file.written",
				path: body.path,
				encoding: body.encoding ?? "utf8",
				size: Buffer.byteLength(body.content, body.encoding ?? "utf8"),
			});
		}
		if (path.endsWith("/commands")) {
			const command = body.command as string;
			if (command === "mkdir -p .ploy/env && chmod 700 .ploy .ploy/env") {
				return commandResponse("");
			}
			let value: Record<string, unknown>;
			if (command.includes("/execution-controller/controller.mjs observe")) {
				value = JSON.parse(command.match(/'(\{.*\})'/)![1]);
			} else if (command.includes("controller.json")) {
				value = JSON.parse(
					[...files.entries()].find(([key]) =>
						key.endsWith(".controller.json"),
					)![1],
				);
			} else {
				const encoded = command.match(/'([A-Za-z0-9_-]+)'$/)![1];
				value = JSON.parse(Buffer.from(encoded, "base64url").toString());
				const phase =
					value.operation === "reserve"
						? "reserved"
						: value.operation === "install"
							? "installed"
							: "started";
				assertPersistedStart(saved.journal.initialLifecycle?.start?.request);
				if (value.operation === "reserve") {
					await state.afterReserve();
				}
				return commandResponse(
					JSON.stringify({
						version: 1,
						sourceSha256: executionInitialSupervisorSha256,
						operation: value.operation,
						startId: value.startId,
						requestHash: value.requestHash,
						initialDescriptorHash: value.initialDescriptorHash,
						actor: value.actor,
						initialAgentHash: value.initialAgentHash,
						runtimeSha256: value.runtimeSha256,
						configSha256: phase === "reserved" ? null : value.configSha256,
						challenge: value.challenge,
						issuedAt: value.issuedAt,
						expiresAt: value.expiresAt,
						observedAt: Date.now(),
						phase,
						process:
							phase === "started"
								? { pid: 1234, startTicks: "99", pgid: 1234 }
								: null,
					}),
				);
			}
			const { challengeIssuedAt: _at, ...assignment } = value;
			return commandResponse(
				JSON.stringify({
					...assignment,
					state: "controller-ready",
					rootBootId: "11111111-1111-4111-8111-111111111111",
					controllerInstanceId: "22222222-2222-4222-8222-222222222222",
					pid: 1234,
					processStart: "99",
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
			);
		}
		if (path === `/sandboxes/${handle}` && method === "DELETE") {
			expect(saved.journal.initialLifecycle?.stop?.state).toBe("intent");
			return Response.json({ operation: { id: deletionId } });
		}
		if (path === `/deletion-operations/${deletionId}`) {
			expect(saved.journal.initialLifecycle?.stop?.deletion?.operationId).toBe(
				deletionId,
			);
			return Response.json({
				operation: {
					id: state.deletionOperation,
					kind: "sandbox",
					targetId: state.deletionTarget,
					status: state.deletionStatus,
					completedAt: new Date().toISOString(),
				},
			});
		}
		throw Error(`Unexpected synthetic provider request ${method} ${path}`);
	};
	const source: typeof fetch = async (input, init) => {
		expect(new URL(String(input)).origin).toBe(config.apiUrl);
		state.sourceCalls++;
		const query = JSON.parse(String(init?.body));
		await state.onSource(query.intent ?? query.action);
		if (material) {
			return await material.sourceTransport(input, init);
		}
		if (state.denied) {
			return new Response("revoked", { status: 409 });
		}
		if (query.authorityClass === "platform-initial-state-request") {
			const original = request("start");
			const facts = {
				initial,
				initialAgentHash: base.initialAgentHash,
				apiUrl: config.apiUrl,
				publicSource: config.initialExecution.publicSource,
				authorization,
				phase: query.intent === "provision" ? "registered" : "starting",
				startingCommitment:
					query.intent === "provision"
						? null
						: {
								requestHash: executionInitialLifecycleRequestHash(original),
								configSha256,
								configByteLength,
							},
			};
			return Response.json(
				signExecutionInitialStateResponse(
					{
						version: 1,
						authorityClass: "backend-initial-state-response",
						purpose: "execution-initial",
						audience: "ploy:execution-initial-state:v1",
						issuerId: issuer.id,
						issuerRevision: 1,
						keyId: "PUBLIC-backend",
						keyRevision: 1,
						registryRevision: 1,
						request: query,
						requestHash: executionInitialStateRequestHash(query),
						nonce: query.nonce,
						issuedAt: Date.now(),
						expiresAt: query.expiresAt,
						facts,
					},
					base.backendPrivate,
				),
			);
		}
		const verified = verifyPlatformExecutionProofRequest(
			query,
			{ ...project, keys: trust.keys },
			Date.now(),
		);
		if (verified.action !== "initial-admission") {
			throw Error("Only synthetic initial admission supported");
		}
		return Response.json(
			signExecutionProofResponse(
				{
					version: 2,
					authorityClass: "backend-proof-response",
					issuerId: issuer.id,
					issuerRevision: 1,
					keyId: "PUBLIC-backend",
					keyRevision: 1,
					registryRevision: 1,
					backendDeploymentId: project.backendDeploymentId,
					purpose: "execution-recovery",
					audience: verified.audience,
					nonce: verified.nonce,
					requestHash: verified.requestHash,
					subjectHash: executionProofSubjectHash(verified),
					issuedAt: Date.now(),
					expiresAt: verified.expiresAt,
					action: "initial-admission",
					subject: verified.subject,
					proof: {
						current: true,
						ownerRevision: authorization.resources.ownerRevision,
						repositoryAuthorizationRevision:
							authorization.resources.repositoryAuthorizationRevision,
						credentialAuthorizationRevision:
							authorization.resources.credentialAuthorizationRevision,
						configurationPolicyRevision:
							authorization.configurationPolicyRevision,
						reservationId: s.reservationId,
						admissionReceiptId: s.originalAdmissionReceiptId,
						originalExecutionExpiresAt: s.executionExpiresAt,
						parentContentHash: s.parentContentHash,
						parentContentRevision: s.parentContentRevision,
						applicationRuntimeSha256: s.applicationRuntimeSha256,
						credentialBindingHash:
							authorization.resources.credentialBindingHash,
						policyPublicationHash: authorization.policyPublicationHash,
						funding: {
							kind: "initial",
							heldSandbox: true,
							heldTurn: false,
							dailyTurnDebit: 0,
							sandboxReservationId: s.reservationId,
							turnReservationId: null,
							policyReceiptId: s.originalFundingReceiptId,
						},
					},
				},
				base.backendPrivate,
			),
		);
	};
	const provision = request("provision");
	const transportErrors: unknown[] = [];
	const checked =
		(transport: typeof fetch): typeof fetch =>
		async (input, init) => {
			try {
				return await transport(input, init);
			} catch (error) {
				transportErrors.push(error);
				throw error;
			}
		};
	let organizationCreated = false;
	const cleanup = async () => {
		vi.restoreAllMocks();
		for (const key of Object.keys(process.env)) {
			if (!(key in oldEnv)) {
				Reflect.deleteProperty(process.env, key);
			}
		}
		Object.assign(process.env, oldEnv);
		if (!organizationCreated) {
			return;
		}
		for (const table of [
			"execution_attempt",
			"execution_allocation",
			"sandbox_recipe_operation",
			"trusted_backend_issuer",
			"sandbox",
			"project",
		]) {
			await pool.query(`DELETE FROM ${table} WHERE organization_id=$1`, [
				s.organizationId,
			]);
		}
		await pool.query(
			"DELETE FROM repository WHERE id=$1 AND organization_id=$2 AND user_id=$3",
			[repositoryId, s.organizationId, ownerUserId],
		);
		await pool.query(
			"DELETE FROM user_organization WHERE id=$1 AND organization_id=$2 AND user_id=$3",
			[ownerMembershipId, s.organizationId, ownerUserId],
		);
		await pool.query("DELETE FROM organization WHERE id=$1", [
			s.organizationId,
		]);
		await pool.query('DELETE FROM "user" WHERE id=$1', [ownerUserId]);
	};
	try {
		await db.insert(tables.organization).values({
			id: s.organizationId,
			name: "PUBLIC SYNTHETIC initial host PG fixture",
		});
		organizationCreated = true;
		// PUBLIC SYNTHETIC facts in the verified owned DB, never a hosted certificate.
		await db.insert(tables.user).values({
			id: ownerUserId,
			email: `${prefix}@example.invalid`,
			name: "PUBLIC SYNTHETIC owner",
		});
		await db.insert(tables.userOrganization).values({
			id: ownerMembershipId,
			userId: ownerUserId,
			organizationId: s.organizationId,
			role: OrganizationRole.OWNER,
		});
		await db.insert(tables.repository).values({
			id: repositoryId,
			provider: RepositoryProvider.PLOY,
			organizationId: s.organizationId,
			userId: ownerUserId,
			storageRepoId: `${s.organizationId}/${prefix}`,
			name: prefix,
			fullName: `PUBLIC-SYNTHETIC/${prefix}`,
			url: "https://example.invalid/public-synthetic",
			cloneUrl: "https://example.invalid/public-synthetic.git",
			defaultBranch: "main",
		});
		await db.insert(tables.project).values({
			id: s.projectId,
			organizationId: s.organizationId,
			repositoryId,
			name: "Initial host PG fixture",
			deploymentUrl: `${prefix}.example.test`,
			latestDeploymentId: project.backendDeploymentId,
		});
		await db.insert(tables.deployment).values({
			id: project.backendDeploymentId,
			projectId: s.projectId,
			commitSha: "0".repeat(40),
			branch: "main",
			sanitizedBranch: "main",
			status: DeploymentStatus.SUCCESS,
			url: base.config.apiUrl,
		});
		await db.insert(tables.customDomain).values({
			id: `${prefix}-domain`,
			projectId: s.projectId,
			domain: new URL(base.config.apiUrl).host,
			branch: "main",
			verified: true,
		});
		const provenance = approvedRecipeOperation?.provenance ?? {
			recipeHash: managedRecipeHash,
			operationId: `${prefix}-recipe`,
			templateName: recipe.template,
			templateSnapshotId: recipe.snapshotId,
		};
		if (approvedRecipeOperation) {
			await db.insert(tables.sandboxRecipeOperation).values({
				id: approvedRecipeOperation.recipe.operationId,
				organizationId: s.organizationId,
				projectId: s.projectId,
				idempotencyKey: `${prefix}-approved-recipe`,
				recipeHash: approvedRecipeOperation.state.recipeHash,
				sourceDigest: approvedRecipeOperation.recipe.sourceDigest,
				recipe: { ...approvedRecipeOperation.recipe },
				state: { ...approvedRecipeOperation.state },
				phase: "ready",
				expiresAt: new Date(approvedRecipeOperation.state.acceptedAt + 600000),
			});
		}
		await db.insert(tables.sandboxProjectPolicy).values({
			projectId: s.projectId,
			organizationId: s.organizationId,
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			templateName: recipe.template,
			templateSnapshotId: recipe.snapshotId,
			revision: 1,
			provenance,
		});
		const initialFacts = await readResourceOwnerDatabaseSnapshot(
			pool,
			scope,
			ownerMembershipId,
		);
		if (!initialFacts?.membership) {
			throw Error("PUBLIC SYNTHETIC owned resource-owner facts missing");
		}
		const grant = resourceOwnerGrantSchema.parse({
			version: 1,
			grantId: `${prefix}-grant`,
			revision: 1,
			status: "active",
			organizationId: s.organizationId,
			projectId: s.projectId,
			policyRevision: initialFacts.policy.revision,
			approvedBy: initialFacts.membership,
			backend: {
				issuerId: s.allocationIssuerId,
				trustedBackendOwnerId: s.trustedBackendOwnerId,
				backendPrincipalId: s.backendPrincipalId,
				backendDeploymentId: project.backendDeploymentId,
				canonicalBackendOrigin: base.config.apiUrl,
				signer: {
					issuerId: sourceKey.issuerId,
					keyId: sourceKey.keyId,
					keyRevision: sourceKey.keyRevision,
					publicKeySha256: createHash("sha256")
						.update(
							createPublicKey(sourceKey.publicKey).export({
								type: "spki",
								format: "der",
							}),
						)
						.digest("hex"),
				},
			},
			native: {
				provider: "boat",
				accountId: nativeAccountId,
				organizationId: recipe.providerOrg,
				templateName: recipe.template,
				templateSnapshotId: recipe.snapshotId,
			},
			resources: {
				databaseBindings: initialFacts.resources.databaseBindings.map(
					({ ownerOrganizationId: _owner, ...binding }) => binding,
				),
				cacheBindings: initialFacts.resources.cacheBindings.map(
					({ ownerOrganizationId: _owner, ...binding }) => binding,
				),
				cronBindings: initialFacts.resources.cronBindings,
			},
		});
		await pool.query(
			"UPDATE sandbox_project_policy SET provenance=$1::jsonb WHERE project_id=$2 AND organization_id=$3",
			[
				JSON.stringify({ ...provenance, executionResourceOwnerGrant: grant }),
				s.projectId,
				s.organizationId,
			],
		);
		const currentFacts = await readResourceOwnerDatabaseSnapshot(pool, scope);
		const projection = resourceOwnerProjectionFromFacts(currentFacts, grant);
		issuer = trustedExecutionIssuerSchema.parse({
			id: s.allocationIssuerId,
			organizationId: s.organizationId,
			projectId: s.projectId,
			trustedBackendOwnerId: s.trustedBackendOwnerId,
			backendPrincipalId: s.backendPrincipalId,
			backendDeploymentId: project.backendDeploymentId,
			issuerRevision: sourceKey.issuerRevision,
			keyRevision: sourceKey.keyRevision,
			publicKey: sourceKey.publicKey,
			certifiedResourceOwnerScopeHash:
				resourceOwnerCertificationHash(projection),
			status: "active",
			publicMetadata: {
				schemaVersion: 2,
				backendOrigin: base.config.apiUrl,
				delegationHash: project.delegationHash,
				keys: trust.keys,
				requestKeyId: platformKey.keyId,
				requestPrivateKeyRef: "PUBLIC-initial-host",
			},
		});
		assertCurrentResourceOwnerIssuer(issuer, currentFacts);
		await db.insert(tables.trustedBackendIssuer).values(issuer);
		await store.withAllocationLock(scope, () =>
			store.reserveInitial(allocation, reserved, {
				image: "PUBLIC-synthetic",
				volumeName: `${prefix}-volume`,
			}),
		);
		vi.spyOn(boat, "createBoatApi").mockImplementation(
			() =>
				new BoatApi(
					new Configuration({
						basePath: "https://provider.invalid",
						accessToken: "PUBLIC-unused",
						fetchApi: checked(transport),
					}),
				),
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(checked(source));
		const service = createPrivateExecutionInitialLifecycleService();
		async function send(
			value: ExecutionInitialLifecycleRequest,
			withConfig = false,
			target = service,
		) {
			const response = await target.handle(
				new Request("https://host.invalid/execution-backends/initial", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: executionSignedBytes({
						request: value,
						...(withConfig ? { config: configBytes } : {}),
					}).toString("utf8"),
				}),
			);
			const raw: unknown = await response.json();
			expect(response.status).toBe(200);
			const body = verifyExecutionInitialLifecycleResponse(raw, value, {
				trust,
				now: Date.now(),
				initial,
				authorization,
				initialAgentHash: base.initialAgentHash,
				originalStartCommitment:
					value.action === "read" || value.action === "stop"
						? value.originalStartCommitment
						: value.action === "start"
							? {
									requestHash: executionInitialLifecycleRequestHash(value),
									configSha256,
									configByteLength,
								}
							: null,
			});
			expect(
				transportErrors,
				"Transport fixture assertions must not disappear inside the service's fail-closed catch",
			).toEqual([]);
			return { status: response.status, body };
		}
		return {
			service,
			request,
			provision,
			send,
			state,
			calls,
			files,
			read,
			independent,
			readAllocation: () => store.allocation(scope),
			cleanup,
			scope,
			initial,
			config,
			deletionId,
			handle,
			factory: createPrivateExecutionInitialLifecycleService,
			transportErrors,
			approvedRecipeOperation,
		};
	} catch (error) {
		await cleanup();
		throw error;
	}
}
function commandResponse(stdout: string) {
	return Response.json({
		ok: true,
		type: "command.finished",
		stdout,
		stderr: "",
		success: true,
		exitCode: 0,
		timedOut: false,
	});
}
function publicInitialHostMaterial() {
	const vector = JSON.parse(
		readFileSync(
			new URL(
				"../../../../packages/sandbox-core/src/execution-admission.vectors.json",
				import.meta.url,
			),
			"utf8",
		),
	) as { initial: { input: unknown } };
	const derived = deriveInitialExecutionAdmission(
		executionInitialAdmissionDescriptorSchema.parse(vector.initial.input),
	);
	const { backendResponseSigner: _old, ...project } =
		derived.descriptor.enrollment;
	const makeKey = (seed: number) =>
		createPrivateKey({
			key: Buffer.concat([
				Buffer.from("302e020100300506032b657004220420", "hex"),
				Buffer.alloc(32, seed),
			]),
			type: "pkcs8",
			format: "der",
		});
	const backend = makeKey(0x31),
		platform = makeKey(0x32),
		evidence = makeKey(0x33);
	const pem = (key: ReturnType<typeof makeKey>) =>
		key.export({ type: "pkcs8", format: "pem" }).toString();
	const trust = executionRegistrationPublicTrustSchema.parse({
		...project,
		keys: (
			[
				[
					"backend-response",
					"PUBLIC-backend",
					backend,
					project.allocationIssuerId,
				],
				[
					"platform-request",
					"PUBLIC-platform",
					platform,
					"PUBLIC-platform-issuer",
				],
				[
					"controller-evidence",
					"PUBLIC-evidence",
					evidence,
					"PUBLIC-platform-issuer",
				],
			] as const
		).map(([role, keyId, key, issuerId]) => ({
			role,
			keyId,
			issuerId,
			issuerRevision: 1,
			keyRevision: 1,
			registryRevision: 1,
			backendDeploymentId: project.backendDeploymentId,
			organizationId: project.organizationId,
			projectId: project.projectId,
			delegationHash: project.delegationHash,
			status: "active",
			publicKey: createPublicKey(key)
				.export({ type: "spki", format: "pem" })
				.toString(),
		})),
	});
	const authorization = {
		configurationPolicyRevision: 7,
		policyPublicationHash: "a".repeat(64),
		resources: {
			ownerRevision: 2,
			repositoryAuthorizationRevision: 3,
			credentialAuthorizationRevision: 4,
			familyAuthorizationRevision: 5,
			credentialBindingHash: "c".repeat(64),
		},
	};
	const agent = {
		family: "codex" as const,
		credentialSource: "ploy_ai" as const,
		model: "PUBLIC-SYNTHETIC-MODEL",
		plan: false,
	};
	const initialAgentHash = executionCanonicalHash("initial-agent", agent),
		s = derived.subject;
	const config: ExecutionInitialLifecycleConfig = {
		apiUrl: "https://backend-fixture.invalid",
		token: "PUBLIC-SYNTHETIC-RUNNER-TOKEN",
		taskId: s.taskId,
		agent,
		cwd: "/workspace/repo",
		journalDir: "/var/lib/phantom/journal",
		uid: 10001,
		gid: 10001,
		env: {},
		inference: true,
		initialExecution: {
			taskId: s.taskId,
			attemptId: s.attemptId,
			epoch: 1,
			bootId: s.bootId,
			conversationId: s.conversationId,
			executionExpiresAt: s.executionExpiresAt,
			initialAgentHash,
			publicSource: {
				repositoryId: "public-fixture",
				url: "https://github.com/example/public-fixture.git",
				revision: "d".repeat(40),
			},
		},
	};
	const header = {
		version: 1,
		authorityClass: "backend-initial-lifecycle-request",
		purpose: "execution-initial",
		audience: "ploy:execution-initial:v1",
		issuerId: project.allocationIssuerId,
		issuerRevision: 1,
		keyId: "PUBLIC-backend",
		keyRevision: 1,
		registryRevision: 1,
		project,
	};
	return {
		derived,
		trust,
		authorization,
		config,
		header,
		initialAgentHash,
		backendPrivate: pem(backend),
		platformPrivate: pem(platform),
		evidencePrivate: pem(evidence),
	};
}
export interface InitialHostPgMaterial {
	descriptor: ExecutionInitialAdmissionDescriptor;
	initial: ExecutionInitialLifecycleSelector;
	trust: ExecutionRegistrationPublicTrust;
	backendPrivate: string;
	platformPrivate: string;
	evidencePrivate: string;
	authorization: NonNullable<
		ExecutionInitialLifecycleExpected["authorization"]
	>;
	initialAgentHash: string;
	configBytes: string;
	sourceTransport: typeof fetch;
}
function approvedInitialHostRecipeOperation(
	scope: { organizationId: string; projectId: string },
	operationId: string,
) {
	const runtime = "export {};\n";
	const recipe: BoatSetupRecipe = {
		...scope,
		operationId,
		sourceKind: "boat-setup",
		boatOrg: "PUBLIC-initial-host",
		setupScript: "true\n",
		sourceDigest: sha256("true\n"),
		runtimeBundleDigest: sha256(runtime),
		cliVersions: { "PUBLIC-runtime": "1" },
		artifacts: [
			{
				name: "runtime-bundle.mjs",
				contentBase64: Buffer.from(runtime).toString("base64"),
				sha256: sha256(runtime),
			},
		],
	};
	const state: BoatRecipeState = {
		...planBoatSetupRecipe(recipe),
		phase: "ready",
		sandboxId: `bx_${randomUUID().replaceAll("-", "")}`,
		snapshotId: "PUBLIC-snapshot",
		machineDeleted: true,
	};
	return { recipe, state, provenance: boatRecipeProvenance(recipe, state) };
}
interface InitialHostPgOptions {
	approvedRecipeOperation?: boolean;
}
