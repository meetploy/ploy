import { randomBytes } from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionCanonicalHash,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import {
	currentAuthorizationSubjectSchema,
	executionAuthorityKeySchema,
	controllerReadyEvidenceSchema,
} from "./execution-proof-contract.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
export const EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS = 250;

/** Trusted invocation pins; never populated from an unverified customer request. */
export const executionRootAuthorizationPinSchema = z
	.object({
		subject: currentAuthorizationSubjectSchema,
		issuerId: id,
		issuerRevision: revision,
		keyRevision: revision,
		revocationRevision: revision,
		allocationCasRevision: revision,
		attemptCasRevision: revision,
		ownerRevision: revision,
		repositoryAuthorizationRevision: revision,
		configurationPolicyRevision: revision,
		policyPublicationHash: hash,
		controllerRegistrationRevision: revision,
	})
	.strict();
export type ExecutionRootAuthorizationPin = z.infer<
	typeof executionRootAuthorizationPinSchema
>;

export const executionRootSnapshotRequestSchema = z
	.object({
		version: z.literal(2),
		purpose: z.literal("execution-recovery"),
		audience: z.literal("ploy:execution-control:v1"),
		pin: executionRootAuthorizationPinSchema,
		controlRequestHash: hash,
		nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
		issuedAt: time,
		expiresAt: time,
	})
	.strict()
	.refine(
		(value) =>
			value.expiresAt > value.issuedAt &&
			value.expiresAt - value.issuedAt <=
				EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS &&
			value.expiresAt <= value.pin.subject.executionExpiresAt,
		{ message: "Invalid Root snapshot lifetime" },
	);
export type ExecutionRootSnapshotRequest = z.infer<
	typeof executionRootSnapshotRequestSchema
>;

export const executionRootSnapshotSchema = z
	.object({
		version: z.literal(2),
		authorityClass: z.literal("platform-execution-snapshot"),
		platformIssuerId: id,
		keyId: id,
		keyRevision: revision,
		registryRevision: revision,
		backendDeploymentId: id,
		purpose: z.literal("execution-recovery"),
		audience: z.literal("ploy:execution-control:v1"),
		request: executionRootSnapshotRequestSchema,
		current: z.literal(true),
		credentialCurrent: z.literal(true),
		upstreamAuthorizationProofHash: hash,
		issuedAt: time,
		expiresAt: time,
		signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
	})
	.strict();
export type ExecutionRootSnapshot = z.infer<typeof executionRootSnapshotSchema>;

function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_AUTHORIZATION_INVALID");
}

export function verifyExecutionRootSnapshot(
	raw: unknown,
	request: ExecutionRootSnapshotRequest,
	trustedKey: unknown,
	now: number,
): ExecutionRootSnapshot {
	const result = executionRootSnapshotSchema.parse(
		typeof raw === "string" ? parseExecutionJson(raw) : raw,
	);
	const expected = executionRootSnapshotRequestSchema.parse(request);
	const key = executionAuthorityKeySchema.parse(trustedKey);
	const subject = expected.pin.subject;
	const { signature, ...signed } = result;
	if (
		!Number.isSafeInteger(now) ||
		now < expected.issuedAt ||
		now >= expected.expiresAt ||
		result.issuedAt < expected.issuedAt ||
		result.issuedAt > now ||
		result.expiresAt <= now ||
		result.expiresAt > expected.expiresAt ||
		key.status !== "active" ||
		key.role !== "controller-evidence" ||
		key.issuerId !== result.platformIssuerId ||
		key.keyId !== result.keyId ||
		key.keyRevision !== result.keyRevision ||
		key.registryRevision !== result.registryRevision ||
		key.backendDeploymentId !== result.backendDeploymentId ||
		key.organizationId !== subject.organizationId ||
		key.projectId !== subject.projectId ||
		executionCanonicalHash("root-snapshot-request", result.request) !==
			executionCanonicalHash("root-snapshot-request", expected) ||
		!verifyExecutionSignature(signed, signature, key.publicKey)
	) {
		return invalid();
	}
	return result;
}

export interface ExecutionRootAuthorizationOptions {
	/** Installed by fixed platform provisioning, NOT caller-selected keys or URLs. */
	trustedKey: z.infer<typeof executionAuthorityKeySchema>;
	/** Independently observed platform registration installed with this process. Never renewed in place. */
	installedController: z.infer<typeof controllerReadyEvidenceSchema>;
	/** Private fixed platform route; no broad platform key/token in Root. No retries. */
	requestSnapshot: (
		request: ExecutionRootSnapshotRequest,
		signal: AbortSignal,
	) => Promise<unknown>;
	/** Independent CURRENT trusted registry read, not a key/status echoed by the snapshot signer. */
	readCurrentKey: (signal: AbortSignal) => Promise<unknown>;
	clock?: () => number;
	monotonic?: () => number;
}
export interface ExecutionRootPermit {
	/** Invoke immediately before each queued effect and throughout streaming. */
	assertFresh: () => void;
}

/** Local-only gate, not an installed controller or an execution capability. No cached permits. */
export class ExecutionRootAuthorizationGate {
	readonly #options: ExecutionRootAuthorizationOptions;
	#generation = 0;
	public constructor(options: ExecutionRootAuthorizationOptions) {
		const trustedKey = executionAuthorityKeySchema.parse(options.trustedKey);
		const installedController = controllerReadyEvidenceSchema.parse(
			options.installedController,
		);
		const { signature, ...evidence } = installedController;
		if (
			trustedKey.status !== "active" ||
			trustedKey.role !== "controller-evidence" ||
			installedController.platformIssuerId !== trustedKey.issuerId ||
			installedController.keyId !== trustedKey.keyId ||
			installedController.keyRevision !== trustedKey.keyRevision ||
			installedController.registryRevision !== trustedKey.registryRevision ||
			installedController.backendDeploymentId !==
				trustedKey.backendDeploymentId ||
			installedController.subject.organizationId !==
				trustedKey.organizationId ||
			installedController.subject.projectId !== trustedKey.projectId ||
			!verifyExecutionSignature(evidence, signature, trustedKey.publicKey)
		) {
			invalid();
		}
		this.#options = Object.freeze({
			...options,
			trustedKey: Object.freeze(trustedKey),
			installedController,
		});
	}
	public invalidate(): void {
		if (this.#generation < Number.MAX_SAFE_INTEGER) {
			this.#generation++;
		}
	}
	public async authorize(
		pin: ExecutionRootAuthorizationPin,
		controlRequestHash: string,
	): Promise<ExecutionRootPermit> {
		this.invalidate();
		if (this.#generation === Number.MAX_SAFE_INTEGER) {
			return invalid();
		}
		const generation = this.#generation;
		const parsed = executionRootAuthorizationPinSchema.parse(pin);
		const {
			executionAction: _action,
			expectedStageReceiptId: _stage,
			credentialBindingHash: _credential,
			credentialAuthorizationRevision: _revision,
			controllerReadyEvidence,
			...assigned
		} = parsed.subject;
		if (
			executionCanonicalHash(
				"root-installed-controller",
				controllerReadyEvidence,
			) !==
				executionCanonicalHash(
					"root-installed-controller",
					this.#options.installedController,
				) ||
			executionCanonicalHash("root-installed-subject", assigned) !==
				executionCanonicalHash(
					"root-installed-subject",
					this.#options.installedController.subject,
				) ||
			parsed.controllerRegistrationRevision !==
				this.#options.installedController.registrationRevision
		) {
			return invalid();
		}
		const monotonic = this.#options.monotonic ?? (() => performance.now());
		const clock = this.#options.clock ?? Date.now;
		const started = monotonic();
		const issuedAt = clock();
		const request = executionRootSnapshotRequestSchema.parse({
			version: 2,
			purpose: "execution-recovery",
			audience: "ploy:execution-control:v1",
			pin,
			controlRequestHash,
			nonce: randomBytes(32).toString("base64url"),
			issuedAt,
			expiresAt: Math.min(
				issuedAt + EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS,
				pin.subject.executionExpiresAt,
			),
		});
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(
						new ExecutionAuthorityError("EXECUTION_ROOT_AUTHORIZATION_INVALID"),
					);
				}, EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS);
			});
			const readCurrentKey = async () => {
				const key = executionAuthorityKeySchema.parse(
					await Promise.race([
						this.#options.readCurrentKey(controller.signal),
						timeout,
					]),
				);
				if (
					key.status !== "active" ||
					executionCanonicalHash("root-snapshot-key", key) !==
						executionCanonicalHash(
							"root-snapshot-key",
							this.#options.trustedKey,
						)
				) {
					return invalid();
				}
				return key;
			};
			await readCurrentKey();
			const raw = await Promise.race([
				this.#options.requestSnapshot(
					structuredClone(request),
					controller.signal,
				),
				timeout,
			]);
			const currentKey = await readCurrentKey();
			const snapshot = verifyExecutionRootSnapshot(
				raw,
				request,
				currentKey,
				clock(),
			);
			const assertFresh = () => {
				const age = monotonic() - started;
				const wall = clock();
				if (
					generation !== this.#generation ||
					!Number.isSafeInteger(wall) ||
					!Number.isFinite(age) ||
					age < 0 ||
					age >= EXECUTION_ROOT_AUTHORIZATION_BUDGET_MS ||
					wall < issuedAt ||
					wall >= snapshot.expiresAt ||
					wall >= request.pin.subject.executionExpiresAt
				) {
					this.invalidate();
					return invalid();
				}
			};
			assertFresh();
			return Object.freeze({ assertFresh });
		} catch {
			this.invalidate();
			return invalid();
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			controller.abort();
		}
	}
}
