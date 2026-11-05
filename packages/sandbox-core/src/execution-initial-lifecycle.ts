import { createHash, createPrivateKey, sign } from "node:crypto";

import { z } from "zod";

import {
	deriveInitialExecutionAdmission,
	executionInitialAdmissionDescriptorSchema,
} from "./execution-admission.js";
import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	controllerReadyEvidenceSchema,
	initialAdmissionSubjectSchema,
} from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";

import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

/** Pure wire validation/authentication only. No owner, effect permit, client, route or runtime. */
export const EXECUTION_INITIAL_LIFECYCLE_PATH = "/execution-backends/initial";
export const EXECUTION_INITIAL_CONFIG_BYTES = 65536;
export const EXECUTION_INITIAL_WRAPPER_BYTES = 131072;
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
function encoded(bytes: number) {
	return z.string().refine((value) => {
		const decoded = Buffer.from(value, "base64url");
		return decoded.length === bytes && decoded.toString("base64url") === value;
	});
}
const nonce = encoded(32);
const signature = encoded(64);
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_INITIAL_LIFECYCLE_INVALID");
}
function rawValue(
	raw: unknown,
	max = EXECUTION_INITIAL_WRAPPER_BYTES,
): unknown {
	if (typeof raw === "string" && Buffer.byteLength(raw) > max) {
		return invalid();
	}
	const value = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	if (executionSignedBytes(value).length > max) {
		return invalid();
	}
	return value;
}
function same(a: unknown, b: unknown) {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
const projectSchema = z
	.object({
		organizationId: id,
		projectId: id,
		trustedBackendOwnerId: id,
		backendPrincipalId: id,
		backendDeploymentId: id,
		allocationIssuerId: id,
		delegationHash: hash,
	})
	.strict();
const resourcesSchema = z
	.object({
		ownerRevision: revision,
		repositoryAuthorizationRevision: revision,
		credentialAuthorizationRevision: revision,
		familyAuthorizationRevision: revision,
		credentialBindingHash: hash,
	})
	.strict();
const authorizationSchema = z
	.object({
		configurationPolicyRevision: revision,
		policyPublicationHash: hash,
		resources: resourcesSchema,
	})
	.strict();
export const executionInitialLifecycleSelectorSchema = z
	.object({
		subject: initialAdmissionSubjectSchema.refine((value) => value.epoch === 1),
		registrationReceiptId: hash,
		initialDescriptorHash: hash,
		startId: hash,
	})
	.strict();
export const executionInitialStartCommitmentSchema = z
	.object({
		requestHash: hash,
		configSha256: hash,
		configByteLength: z
			.number()
			.int()
			.min(1)
			.max(EXECUTION_INITIAL_CONFIG_BYTES),
	})
	.strict();
const header = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("backend-initial-lifecycle-request"),
		purpose: z.literal("execution-initial"),
		audience: z.literal("ploy:execution-initial:v1"),
		issuerId: id,
		issuerRevision: revision,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		project: projectSchema,
		nonce,
		issuedAt: time,
		expiresAt: time,
		signature,
	})
	.strict();
const describe = header.extend({ action: z.literal("describe") }).strict();
const provision = header
	.extend({
		action: z.literal("provision"),
		initial: executionInitialLifecycleSelectorSchema,
		descriptor: executionInitialAdmissionDescriptorSchema,
		authorization: authorizationSchema,
	})
	.strict();
const start = header
	.extend({
		action: z.literal("start"),
		initial: executionInitialLifecycleSelectorSchema,
		authorization: authorizationSchema,
		initialAgentHash: hash,
		configSha256: hash,
		configByteLength: z
			.number()
			.int()
			.min(1)
			.max(EXECUTION_INITIAL_CONFIG_BYTES),
	})
	.strict();
const read = header
	.extend({
		action: z.literal("read"),
		initial: executionInitialLifecycleSelectorSchema,
		originalStartCommitment: executionInitialStartCommitmentSchema.nullable(),
	})
	.strict();
const stop = header
	.extend({
		action: z.literal("stop"),
		initial: executionInitialLifecycleSelectorSchema,
		originalStartCommitment: executionInitialStartCommitmentSchema.nullable(),
	})
	.strict();
export const executionInitialLifecycleRequestSchema = z
	.discriminatedUnion("action", [describe, provision, start, read, stop])
	.superRefine((value, context) => {
		const max =
			value.action === "provision"
				? 120000
				: ["describe", "read"].includes(value.action)
					? 3000
					: 30000;
		if (
			value.issuedAt >= value.expiresAt ||
			value.expiresAt - value.issuedAt > max
		) {
			context.addIssue({
				code: "custom",
				message: "Invalid original authority window",
			});
		}
		if (value.action === "provision" || value.action === "start") {
			if (value.expiresAt > value.initial.subject.executionExpiresAt) {
				context.addIssue({
					code: "custom",
					message: "Original allocation deadline exceeded",
				});
			}
		}
		if (value.action !== "describe") {
			for (const key of [
				"organizationId",
				"projectId",
				"trustedBackendOwnerId",
				"backendPrincipalId",
				"allocationIssuerId",
			] as const) {
				if (value.project[key] !== value.initial.subject[key]) {
					context.addIssue({
						code: "custom",
						message: "Registered scope mismatch",
					});
				}
			}
			if (
				value.initial.startId !==
				executionCanonicalHash("execution-initial-lifecycle", {
					initialDescriptorHash: value.initial.initialDescriptorHash,
				})
			) {
				context.addIssue({
					code: "custom",
					message: "FIRST lifecycle selector mismatch",
				});
			}
		}
		if (value.action === "provision") {
			const derived = deriveInitialExecutionAdmission(value.descriptor);
			if (
				!same(derived.subject, value.initial.subject) ||
				executionCanonicalHash(
					"execution-initial-descriptor",
					derived.descriptor,
				) !== value.initial.initialDescriptorHash ||
				!same(derived.descriptor.enrollment, {
					...value.project,
					backendResponseSigner:
						derived.descriptor.enrollment.backendResponseSigner,
				})
			) {
				context.addIssue({
					code: "custom",
					message: "Full original descriptor mismatch",
				});
			}
		}
	});
export type ExecutionInitialLifecycleRequest = z.infer<
	typeof executionInitialLifecycleRequestSchema
>;
const httpsUrl = z
	.string()
	.max(2048)
	.refine((value) => {
		try {
			const url = new URL(value);
			return (
				url.protocol === "https:" &&
				!url.username &&
				!url.password &&
				!url.search &&
				!url.hash &&
				url.href.replace(/\/$/, "") === value
			);
		} catch {
			return false;
		}
	});
const publicSource = z
	.object({
		repositoryId: z.string().min(1).max(100),
		url: httpsUrl,
		revision: z.string().regex(/^[a-f0-9]{40}$/),
	})
	.strict();
const agent = z
	.object({
		family: z.enum(["claude", "codex", "opencode"]),
		credentialSource: z.literal("ploy_ai"),
		model: z
			.string()
			.min(1)
			.max(200)
			.refine((value) => value.trim().length > 0),
		effort: z.string().max(80).optional(),
		plan: z.boolean(),
	})
	.strict();
export const executionInitialLifecycleConfigSchema = z
	.object({
		apiUrl: httpsUrl,
		token: z
			.string()
			.min(1)
			.max(EXECUTION_INITIAL_CONFIG_BYTES)
			.refine((value) => !value.includes("\0")),
		taskId: id,
		agent,
		cwd: z.literal("/workspace/repo"),
		journalDir: z.literal("/var/lib/phantom/journal"),
		uid: z.literal(10001),
		gid: z.literal(10001),
		env: z.object({}).strict(),
		inference: z.literal(true),
		initialExecution: z
			.object({
				taskId: id,
				attemptId: id,
				epoch: z.literal(1),
				bootId: id,
				conversationId: id,
				executionExpiresAt: time,
				initialAgentHash: hash,
				publicSource,
			})
			.strict(),
	})
	.strict();
export type ExecutionInitialLifecycleConfig = z.infer<
	typeof executionInitialLifecycleConfigSchema
>;
export const executionInitialLifecycleCarrierSchema = z.union([
	z
		.object({
			request: start,
			config: z
				.string()
				.min(1)
				.refine(
					(value) => Buffer.byteLength(value) <= EXECUTION_INITIAL_CONFIG_BYTES,
				),
		})
		.strict(),
	z
		.object({
			request: z.discriminatedUnion("action", [
				describe,
				provision,
				read,
				stop,
			]),
		})
		.strict(),
]);
export type ExecutionInitialLifecycleCarrier = z.infer<
	typeof executionInitialLifecycleCarrierSchema
>;
export interface ExecutionInitialLifecycleConfigExpected {
	apiUrl: string;
	initialAgentHash: string;
	publicSource: ExecutionInitialLifecycleConfig["initialExecution"]["publicSource"];
}
export function parseExecutionInitialLifecycleCarrier(
	raw: unknown,
	expectedConfig?: ExecutionInitialLifecycleConfigExpected,
): ExecutionInitialLifecycleCarrier {
	try {
		if (expectedConfig !== undefined) {
			executionSignedBytes(expectedConfig);
		}
		const value = executionInitialLifecycleCarrierSchema.parse(rawValue(raw));
		const request = executionInitialLifecycleRequestSchema.parse(value.request);
		if ("config" in value && request.action === "start") {
			if (!expectedConfig) {
				return invalid();
			}
			const config = executionInitialLifecycleConfigSchema.parse(
				rawValue(value.config, EXECUTION_INITIAL_CONFIG_BYTES),
			);
			const canonical = executionSignedBytes(config);
			const initial = config.initialExecution,
				subject = request.initial.subject;
			if (
				canonical.toString("utf8") !== value.config ||
				canonical.length !== request.configByteLength ||
				createHash("sha256").update(canonical).digest("hex") !==
					request.configSha256 ||
				config.apiUrl !== expectedConfig.apiUrl ||
				request.initialAgentHash !== expectedConfig.initialAgentHash ||
				initial.initialAgentHash !== request.initialAgentHash ||
				executionCanonicalHash("initial-agent", config.agent) !==
					request.initialAgentHash ||
				!same(initial.publicSource, expectedConfig.publicSource) ||
				config.taskId !== subject.taskId ||
				initial.taskId !== subject.taskId ||
				initial.attemptId !== subject.attemptId ||
				initial.bootId !== subject.bootId ||
				initial.conversationId !== subject.conversationId ||
				initial.executionExpiresAt !== subject.executionExpiresAt
			) {
				return invalid();
			}
		}
		return value;
	} catch {
		return invalid();
	}
}
const unavailable = z
	.object({
		state: z.literal("unavailable"),
		reason: z.enum([
			"not-implemented",
			"qualification-required",
			"current-authorization-denied",
			"expired",
			"owner-unavailable",
		]),
	})
	.strict();
const conflict = z
	.object({
		state: z.literal("conflict"),
		reason: z.enum([
			"selector-mismatch",
			"commitment-mismatch",
			"consumed",
			"replayed",
		]),
	})
	.strict();
const failure = z.union([
	unavailable,
	conflict,
	z
		.object({
			state: z.literal("unknown"),
			reason: z.enum([
				"unobserved",
				"acknowledgement-lost",
				"owner-unavailable",
				"cleanup-unconfirmed",
			]),
		})
		.strict(),
	z
		.object({
			state: z.literal("tainted"),
			reason: z.enum([
				"delivery-unconfirmed",
				"cleanup-unconfirmed",
				"unexpected-actor",
				"image-mismatch",
			]),
		})
		.strict(),
]);
const ready = z
	.object({
		state: z.literal("controller-ready"),
		controllerReadyEvidence: controllerReadyEvidenceSchema,
		noAgentObservedAt: time,
	})
	.strict();
const running = z
	.object({
		state: z.literal("supervisor-running"),
		stagingCleanup: z.literal("confirmed"),
		processObservedAt: time,
	})
	.strict();
const erased = z
	.object({
		state: z.literal("teardown-confirmed"),
		erasure: z
			.object({
				providerOperationId: id,
				completedAt: time,
				deletionReceiptHash: hash,
			})
			.strict(),
	})
	.strict();
const replyHeader = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("platform-initial-lifecycle-response"),
		purpose: z.literal("execution-initial"),
		audience: z.string().max(256),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		project: projectSchema,
		requestHash: hash,
		nonce,
		observedAt: time,
		issuedAt: time,
		expiresAt: time,
		signature,
	})
	.strict();
const bound = {
	initial: executionInitialLifecycleSelectorSchema,
	originalStartCommitment: executionInitialStartCommitmentSchema.nullable(),
};
const software = z
	.object({
		state: z.literal("software-description"),
		executionAuthorized: z.literal(false),
		rootOutcome: z.literal("unobserved"),
		software: z
			.object({
				protocolVersion: z.literal(1),
				implemented: z.boolean(),
				provision: z.boolean(),
				start: z.boolean(),
				read: z.boolean(),
				stop: z.boolean(),
				stableProcessIds: z.boolean(),
				protectedSdkCarrier: z.boolean(),
				publicRepositoriesOnly: z.literal(true),
				applicationRuntimeSha256: hash.nullable(),
				agentFamilies: z
					.array(z.enum(["claude", "codex", "opencode"]))
					.max(3)
					.refine((values) => new Set(values).size === values.length),
			})
			.strict(),
	})
	.strict();
export const executionInitialLifecycleResponseSchema = z
	.discriminatedUnion("action", [
		replyHeader
			.extend({
				action: z.literal("describe"),
				result: z.union([
					software,
					unavailable,
					z
						.object({
							state: z.literal("conflict"),
							reason: z.literal("replayed"),
						})
						.strict(),
				]),
			})
			.strict(),
		replyHeader
			.extend({
				action: z.literal("provision"),
				initial: executionInitialLifecycleSelectorSchema,
				originalStartCommitment: z.null(),
				result: z.union([ready, failure]),
			})
			.strict(),
		replyHeader
			.extend({
				action: z.literal("start"),
				initial: executionInitialLifecycleSelectorSchema,
				originalStartCommitment: executionInitialStartCommitmentSchema,
				result: z.union([running, failure]),
			})
			.strict(),
		replyHeader
			.extend({
				action: z.literal("read"),
				...bound,
				result: z.union([
					z
						.object({ state: z.literal("not-started"), controller: ready })
						.strict(),
					running,
					z
						.object({
							state: z.literal("supervisor-stopped"),
							processObservedAt: time,
						})
						.strict(),
					erased,
					failure,
				]),
			})
			.strict(),
		replyHeader
			.extend({
				action: z.literal("stop"),
				...bound,
				result: z.union([erased, failure]),
			})
			.strict(),
	])
	.superRefine((value, context) => {
		if (
			value.observedAt > value.issuedAt ||
			value.issuedAt >= value.expiresAt
		) {
			context.addIssue({ code: "custom", message: "Invalid response clock" });
		}
		const result = value.result;
		if (
			("processObservedAt" in result &&
				result.processObservedAt > value.observedAt) ||
			(result.state === "teardown-confirmed" &&
				result.erasure.completedAt > value.observedAt)
		) {
			context.addIssue({ code: "custom", message: "Future observation" });
		}
		const controller =
			result.state === "controller-ready"
				? result
				: result.state === "not-started"
					? result.controller
					: undefined;
		if (
			controller &&
			(controller.noAgentObservedAt > value.observedAt ||
				controller.controllerReadyEvidence.observedAt >
					controller.noAgentObservedAt)
		) {
			context.addIssue({
				code: "custom",
				message: "Invalid no-agent observation clock",
			});
		}
	});
export type ExecutionInitialLifecycleResponse = z.infer<
	typeof executionInitialLifecycleResponseSchema
>;
export type ExecutionInitialLifecycleSelector = z.infer<
	typeof executionInitialLifecycleSelectorSchema
>;
export type ExecutionInitialStartCommitment = z.infer<
	typeof executionInitialStartCommitmentSchema
>;
export interface ExecutionInitialLifecycleExpected {
	trust: ExecutionRegistrationPublicTrust;
	now: number;
	initial?: ExecutionInitialLifecycleSelector;
	authorization?: z.infer<typeof authorizationSchema>;
	initialAgentHash?: string;
	originalStartCommitment?: ExecutionInitialStartCommitment | null;
}
function project(trust: ExecutionRegistrationPublicTrust) {
	const { keys: _keys, ...scope } = trust;
	return scope;
}
function trustFrame(raw: unknown) {
	const trust = executionRegistrationPublicTrustSchema.parse(rawValue(raw));
	const identities = new Set<string>(),
		active = new Set<string>();
	for (const key of trust.keys) {
		const identity = executionSignedBytes([
			key.issuerId,
			key.keyId,
			key.keyRevision,
			key.registryRevision,
		]).toString();
		const name = executionSignedBytes([key.issuerId, key.keyId]).toString();
		if (
			identities.has(identity) ||
			(key.status === "active" && active.has(name)) ||
			trust.keys.some(
				(other) => other.publicKey === key.publicKey && other.role !== key.role,
			)
		) {
			return invalid();
		}
		identities.add(identity);
		if (key.status === "active") {
			active.add(name);
		}
	}
	return trust;
}
function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function authenticate(
	value: {
		signature: string;
		keyId: string;
		keyRevision: number;
		registryRevision: number;
	},
	issuerId: string,
	role: "backend-response" | "platform-request" | "controller-evidence",
	trust: ExecutionRegistrationPublicTrust,
	issuerRevision?: number,
) {
	const keys = trust.keys.filter(
		(key) =>
			key.status === "active" &&
			key.role === role &&
			key.issuerId === issuerId &&
			key.keyId === value.keyId &&
			key.keyRevision === value.keyRevision &&
			key.registryRevision === value.registryRevision &&
			(issuerRevision === undefined || key.issuerRevision === issuerRevision),
	);
	if (
		keys.length !== 1 ||
		!verifyExecutionSignature(
			unsigned(value),
			value.signature,
			keys[0].publicKey,
		)
	) {
		return invalid();
	}
}
export function executionInitialLifecycleRequestHash(raw: unknown): string {
	try {
		return executionCanonicalHash(
			"execution-initial-lifecycle-request",
			executionInitialLifecycleRequestSchema.parse(rawValue(raw)),
		);
	} catch {
		return invalid();
	}
}
/** Metadata authentication ONLY; actual current reads, owner lock, clocks and one-shot effects remain server-owned. */
export function verifyExecutionInitialLifecycleRequest(
	raw: unknown,
	expected: ExecutionInitialLifecycleExpected,
): ExecutionInitialLifecycleRequest {
	try {
		executionSignedBytes(expected);
		const value = executionInitialLifecycleRequestSchema.parse(rawValue(raw)),
			trust = trustFrame(expected.trust);
		if (
			!Number.isSafeInteger(expected.now) ||
			expected.now < value.issuedAt ||
			expected.now >= value.expiresAt ||
			!same(value.project, project(trust)) ||
			value.issuerId !== trust.allocationIssuerId
		) {
			return invalid();
		}
		authenticate(
			value,
			value.issuerId,
			"backend-response",
			trust,
			value.issuerRevision,
		);
		if (
			value.action !== "describe" &&
			(!expected.initial || !same(value.initial, expected.initial))
		) {
			return invalid();
		}
		if (value.action === "provision" || value.action === "start") {
			if (
				!expected.authorization ||
				!same(value.authorization, expected.authorization) ||
				expected.now >= value.initial.subject.executionExpiresAt
			) {
				return invalid();
			}
		}
		if (
			value.action === "start" &&
			value.initialAgentHash !== hash.parse(expected.initialAgentHash)
		) {
			return invalid();
		}
		if (
			(value.action === "read" || value.action === "stop") &&
			(!Object.hasOwn(expected, "originalStartCommitment") ||
				!same(value.originalStartCommitment, expected.originalStartCommitment))
		) {
			return invalid();
		}
		return value;
	} catch {
		return invalid();
	}
}
export function verifyExecutionInitialLifecycleResponse(
	raw: unknown,
	rawRequest: unknown,
	expected: ExecutionInitialLifecycleExpected,
): ExecutionInitialLifecycleResponse {
	try {
		executionSignedBytes(expected);
		const request = verifyExecutionInitialLifecycleRequest(
				rawRequest,
				expected,
			),
			value = executionInitialLifecycleResponseSchema.parse(
				rawValue(raw, 65536),
			),
			trust = trustFrame(expected.trust);
		if (
			value.action !== request.action ||
			value.audience !==
				`backend-execution-initial:${trust.backendDeploymentId}:v1` ||
			!same(value.project, request.project) ||
			value.requestHash !== executionInitialLifecycleRequestHash(request) ||
			value.nonce !== request.nonce ||
			value.issuedAt < request.issuedAt ||
			value.observedAt < request.issuedAt ||
			value.expiresAt > request.expiresAt ||
			expected.now < value.issuedAt ||
			expected.now >= value.expiresAt
		) {
			return invalid();
		}
		authenticate(value, value.platformIssuerId, "platform-request", trust);
		if (request.action !== "describe" && value.action !== "describe") {
			if (!same(value.initial, request.initial)) {
				return invalid();
			}
			const commitment =
				request.action === "start"
					? {
							requestHash: executionInitialLifecycleRequestHash(request),
							configSha256: request.configSha256,
							configByteLength: request.configByteLength,
						}
					: request.action === "provision"
						? null
						: request.originalStartCommitment;
			const absentStartContext =
				(request.action === "read" || request.action === "stop") &&
				request.originalStartCommitment !== null &&
				value.originalStartCommitment === null &&
				((request.action === "read" && value.result.state === "not-started") ||
					value.result.state === "teardown-confirmed");
			if (
				!same(value.originalStartCommitment, commitment) &&
				!absentStartContext
			) {
				return invalid();
			}
			if (
				request.action === "read" &&
				request.originalStartCommitment === null &&
				![
					"not-started",
					"teardown-confirmed",
					"unavailable",
					"conflict",
					"unknown",
					"tainted",
				].includes(value.result.state)
			) {
				return invalid();
			}
			if (
				request.action === "read" &&
				value.originalStartCommitment !== null &&
				value.result.state === "not-started"
			) {
				return invalid();
			}
			const controller =
				value.result.state === "controller-ready"
					? value.result
					: value.result.state === "not-started"
						? value.result.controller
						: undefined;
			if (controller) {
				const evidence = controller.controllerReadyEvidence;
				if (
					controller.noAgentObservedAt < request.issuedAt ||
					evidence.backendDeploymentId !== trust.backendDeploymentId
				) {
					return invalid();
				}
				for (const [key, item] of Object.entries(request.initial.subject)) {
					if (
						Object.hasOwn(evidence.subject, key) &&
						!same(item, evidence.subject[key as keyof typeof evidence.subject])
					) {
						return invalid();
					}
				}
				authenticate(
					evidence,
					evidence.platformIssuerId,
					"controller-evidence",
					trust,
				);
			}
		}
		return value;
	} catch {
		return invalid();
	}
}
function signRecord<T extends { signature: string }>(
	schema: z.ZodType<T>,
	raw: unknown,
	privateKey: string,
): T {
	const input = rawValue(raw);
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		"signature" in input ||
		privateKey.length > 4096
	) {
		return invalid();
	}
	const parsed = schema.parse({ ...input, signature: "A".repeat(86) });
	const key = createPrivateKey(privateKey);
	if (key.asymmetricKeyType !== "ed25519") {
		return invalid();
	}
	return schema.parse({
		...unsigned(parsed),
		signature: sign(null, executionSignedBytes(unsigned(parsed)), key).toString(
			"base64url",
		),
	});
}
export function signExecutionInitialLifecycleRequest(
	raw: unknown,
	privateKey: string,
): ExecutionInitialLifecycleRequest {
	try {
		return signRecord(executionInitialLifecycleRequestSchema, raw, privateKey);
	} catch {
		return invalid();
	}
}
export function signExecutionInitialLifecycleResponse(
	raw: unknown,
	privateKey: string,
): ExecutionInitialLifecycleResponse {
	try {
		return signRecord(executionInitialLifecycleResponseSchema, raw, privateKey);
	} catch {
		return invalid();
	}
}
