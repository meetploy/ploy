import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";

import { deriveInitialExecutionAdmission } from "@/execution-admission.js";
import {
	executionCanonicalHash,
	executionSignedBytes,
} from "@/execution-authority.js";
import {
	executionInitialLifecycleRequestHash,
	signExecutionInitialLifecycleRequest,
	signExecutionInitialLifecycleResponse,
} from "@/execution-initial-lifecycle.js";
import { signControllerReadyEvidence } from "@/execution-proof-auth.js";
import { assignedExecutionSubjectSchema } from "@/execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "@/execution-registration.js";

import type {
	ExecutionInitialLifecycleConfig,
	ExecutionInitialLifecycleExpected,
	ExecutionInitialLifecycleRequest,
} from "@/execution-initial-lifecycle.js";

/** PUBLIC SYNTHETIC deterministic seeds and bytes. NEVER enroll; no actual provider or observation. */
export function initialLifecycleFixture() {
	const vector = JSON.parse(
		readFileSync(
			new URL("../execution-admission.vectors.json", import.meta.url),
			"utf8",
		),
	);
	const derived = deriveInitialExecutionAdmission(vector.initial.input);
	const { backendResponseSigner: _oldSigner, ...project } =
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
	const common = {
		backendDeploymentId: project.backendDeploymentId,
		organizationId: project.organizationId,
		projectId: project.projectId,
		delegationHash: project.delegationHash,
		status: "active",
	};
	const keyRecord = (
		role: string,
		keyId: string,
		key: ReturnType<typeof makeKey>,
		issuerId: string,
	) => ({
		...common,
		role,
		keyId,
		issuerId,
		issuerRevision: 1,
		keyRevision: 1,
		registryRevision: 1,
		publicKey: createPublicKey(key)
			.export({ type: "spki", format: "pem" })
			.toString(),
	});
	const trust = executionRegistrationPublicTrustSchema.parse({
		...project,
		keys: [
			keyRecord(
				"backend-response",
				"PUBLIC-backend",
				backend,
				project.allocationIssuerId,
			),
			keyRecord(
				"platform-request",
				"PUBLIC-platform",
				platform,
				"PUBLIC-platform-issuer",
			),
			keyRecord(
				"controller-evidence",
				"PUBLIC-evidence",
				evidence,
				"PUBLIC-platform-issuer",
			),
		],
	});
	const initialDescriptorHash = executionCanonicalHash(
		"execution-initial-descriptor",
		derived.descriptor,
	);
	const initial = {
		subject: { ...derived.subject, epoch: 1 as const },
		registrationReceiptId: "a".repeat(64),
		initialDescriptorHash,
		startId: executionCanonicalHash("execution-initial-lifecycle", {
			initialDescriptorHash,
		}),
	};
	const authorization = {
		configurationPolicyRevision: 7,
		policyPublicationHash: "b".repeat(64),
		resources: {
			ownerRevision: 2,
			repositoryAuthorizationRevision: 3,
			credentialAuthorizationRevision: 4,
			familyAuthorizationRevision: 5,
			credentialBindingHash: "c".repeat(64),
		},
	};
	const at = 2000;
	const agent = {
		family: "codex" as const,
		credentialSource: "ploy_ai" as const,
		model: "PUBLIC-SYNTHETIC-MODEL",
		plan: false,
	};
	const initialAgentHash = executionCanonicalHash("initial-agent", agent);
	const source = {
		repositoryId: "public-fixture",
		url: "https://github.com/example/public-fixture.git",
		revision: "d".repeat(40),
	};
	const config: ExecutionInitialLifecycleConfig = {
		apiUrl: "https://backend-fixture.invalid",
		token: "PUBLIC-SYNTHETIC-RUNNER-TOKEN",
		taskId: initial.subject.taskId,
		agent,
		cwd: "/workspace/repo",
		journalDir: "/var/lib/phantom/journal",
		uid: 10001,
		gid: 10001,
		env: {},
		inference: true,
		initialExecution: {
			taskId: initial.subject.taskId,
			attemptId: initial.subject.attemptId,
			epoch: 1,
			bootId: initial.subject.bootId,
			conversationId: initial.subject.conversationId,
			executionExpiresAt: initial.subject.executionExpiresAt,
			initialAgentHash,
			publicSource: source,
		},
	};
	const configBytes = executionSignedBytes(config).toString("utf8");
	const configSha256 = createHash("sha256").update(configBytes).digest("hex"),
		configByteLength = Buffer.byteLength(configBytes);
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
		nonce: Buffer.alloc(32, 0x34).toString("base64url"),
		issuedAt: at,
		expiresAt: at + 1000,
	};
	const start = signExecutionInitialLifecycleRequest(
		{
			...header,
			nonce: Buffer.alloc(32, 0x36).toString("base64url"),
			action: "start",
			initial,
			authorization,
			initialAgentHash,
			configSha256,
			configByteLength,
		},
		pem(backend),
	);
	const commitment = {
		requestHash: executionInitialLifecycleRequestHash(start),
		configSha256,
		configByteLength,
	};
	const request = (
		action: ExecutionInitialLifecycleRequest["action"],
		preStart = false,
	) => {
		if (action === "start") {
			return start;
		}
		return signExecutionInitialLifecycleRequest(
			{
				...header,
				nonce: Buffer.alloc(
					32,
					0x34 +
						["describe", "provision", "start", "read", "stop"].indexOf(action) +
						(preStart ? 0x10 : 0),
				).toString("base64url"),
				action,
				...(action === "describe" ? {} : { initial }),
				...(action === "provision"
					? { descriptor: derived.descriptor, authorization }
					: {}),
				...(["read", "stop"].includes(action)
					? { originalStartCommitment: preStart ? null : commitment }
					: {}),
			},
			pem(backend),
		);
	};
	const expected = (preStart = false): ExecutionInitialLifecycleExpected => ({
		trust,
		now: at + 10,
		initial,
		authorization,
		initialAgentHash,
		originalStartCommitment: preStart ? null : commitment,
	});
	const assigned = assignedExecutionSubjectSchema.parse(
		Object.fromEntries(
			Object.keys(assignedExecutionSubjectSchema.shape).map((key) => [
				key,
				(initial.subject as Record<string, unknown>)[key] ??
					(
						{
							assignedScopeHash: "e".repeat(64),
							physicalSandboxId: "PUBLIC-SYNTHETIC-PHYSICAL",
							controllerInstanceId: "PUBLIC-controller",
							rootBootId: "PUBLIC-root",
							controllerRegistrationId: "PUBLIC-registration",
						} as Record<string, unknown>
					)[key],
			]),
		),
	);
	const ready = signControllerReadyEvidence(
		{
			version: 2,
			authorityClass: "platform-controller-evidence",
			platformIssuerId: "PUBLIC-platform-issuer",
			keyId: "PUBLIC-evidence",
			keyRevision: 1,
			registryRevision: 1,
			backendDeploymentId: project.backendDeploymentId,
			purpose: "execution-recovery",
			audience: `phantom:controller-evidence:${project.backendDeploymentId}:v2`,
			observedAt: at,
			kind: "controller-ready",
			subject: assigned,
			platformControllerSha256: "f".repeat(64),
			registrationRevision: 1,
			allocationReceiptId: "PUBLIC-allocation",
			providerObservationReceiptId: "PUBLIC-provider-observation",
			challengeHash: "0".repeat(64),
		},
		pem(evidence),
	);
	const controller = {
		state: "controller-ready",
		controllerReadyEvidence: ready,
		noAgentObservedAt: at + 5,
	};
	const reply = (input: ExecutionInitialLifecycleRequest) => {
		const originalStartCommitment =
			input.action === "provision"
				? null
				: input.action === "start"
					? commitment
					: input.action === "describe"
						? undefined
						: input.originalStartCommitment;
		const result =
			input.action === "describe"
				? {
						state: "software-description",
						executionAuthorized: false,
						rootOutcome: "unobserved",
						software: {
							protocolVersion: 1,
							implemented: true,
							provision: true,
							start: true,
							read: true,
							stop: true,
							stableProcessIds: true,
							protectedSdkCarrier: true,
							publicRepositoriesOnly: true,
							applicationRuntimeSha256:
								initial.subject.applicationRuntimeSha256,
							agentFamilies: ["codex"],
						},
					}
				: input.action === "provision"
					? controller
					: input.action === "stop"
						? {
								state: "teardown-confirmed",
								erasure: {
									providerOperationId: "PUBLIC-deletion",
									completedAt: at + 5,
									deletionReceiptHash: "1".repeat(64),
								},
							}
						: input.action === "read" && input.originalStartCommitment === null
							? { state: "not-started", controller }
							: {
									state: "supervisor-running",
									stagingCleanup: "confirmed",
									processObservedAt: at + 5,
								};
		return signExecutionInitialLifecycleResponse(
			{
				version: 1,
				authorityClass: "platform-initial-lifecycle-response",
				purpose: "execution-initial",
				audience: `backend-execution-initial:${project.backendDeploymentId}:v1`,
				platformIssuerId: "PUBLIC-platform-issuer",
				keyId: "PUBLIC-platform",
				keyRevision: 1,
				registryRevision: 1,
				project,
				requestHash: executionInitialLifecycleRequestHash(input),
				nonce: input.nonce,
				observedAt: at + 5,
				issuedAt: at + 5,
				expiresAt: input.expiresAt,
				action: input.action,
				...(input.action === "describe"
					? {}
					: { initial, originalStartCommitment }),
				result,
			},
			pem(platform),
		);
	};
	const replyAbsentStart = (
		input: ExecutionInitialLifecycleRequest,
		state: "not-started" | "teardown-confirmed",
	) => {
		if (
			(input.action !== "read" && input.action !== "stop") ||
			(input.action === "stop" && state === "not-started")
		) {
			throw Error("Invalid absent START fixture");
		}
		const { signature: _signature, ...body } = reply(input);
		const template = reply(
			request(state === "not-started" ? "read" : "stop", true),
		);
		return signExecutionInitialLifecycleResponse(
			{ ...body, originalStartCommitment: null, result: template.result },
			pem(platform),
		);
	};
	return {
		derived,
		trust,
		initial,
		authorization,
		at,
		config,
		configBytes,
		configSha256,
		configByteLength,
		initialAgentHash,
		header,
		start,
		commitment,
		request,
		expected,
		ready,
		reply,
		replyAbsentStart,
		configExpected: {
			apiUrl: config.apiUrl,
			initialAgentHash,
			publicSource: source,
		},
		backendPrivate: pem(backend),
		platformPrivate: pem(platform),
		evidencePrivate: pem(evidence),
	};
}
