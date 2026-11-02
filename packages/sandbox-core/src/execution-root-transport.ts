import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	diffieHellman,
	hkdfSync,
	createCipheriv,
	createDecipheriv,
	randomBytes,
	sign,
} from "node:crypto";

import { z } from "zod";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
	parseExecutionJson,
	verifyExecutionSignature,
} from "./execution-authority.js";
import { executionAssertionSchema } from "./execution-control.js";
import { controllerReadyEvidenceSchema } from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";

import type { ControllerReadyEvidence } from "./execution-proof-contract.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";
import type { KeyObject } from "node:crypto";

export type RootBootTarget = z.infer<typeof rootBootTargetSchema>;

const f = executionAssertionSchema.shape;
const signature = f.signature.refine(
	(v) => Buffer.from(v, "base64url").toString("base64url") === v,
);
function bytes(size: number) {
	return z.string().refine((v) => {
		const b = Buffer.from(v, "base64url");
		return b.length === size && b.toString("base64url") === v;
	});
}
const spki = z
	.string()
	.min(40)
	.max(128)
	.refine((v) => {
		try {
			publicKey(v);
			return true;
		} catch {
			return false;
		}
	});
export const rootBootTargetSchema = z
	.object({
		organizationId: f.issuerId,
		projectId: f.issuerId,
		allocationId: f.allocationId,
		attemptId: f.attemptId,
		epoch: f.epoch,
		bootId: f.bootId,
		physicalSandboxId: f.issuerId,
		assignedScopeHash: f.scopeHash,
		platformControllerSha256: f.contentHash,
		rootBootId: f.rootBootId,
		controllerInstanceId: f.controllerInstanceId,
		originalExecutionExpiresAt: f.expiresAt,
	})
	.strict();
const processSchema = z
	.object({
		pid: z.number().int().min(1).max(4194304),
		startTicks: z.string().regex(/^[0-9]{1,64}$/),
	})
	.strict();
export const rootRecipientObservationSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("root-recipient-observation"),
		challenge: f.nonce,
		target: rootBootTargetSchema,
		rootProcess: processSchema,
		recipient: z
			.object({
				algorithm: z.literal("X25519"),
				publicKeySpki: spki,
				publicKeySha256: f.contentHash,
				provisionId: f.idempotencyKey,
			})
			.strict(),
		observedAt: f.issuedAt,
	})
	.strict()
	.refine(
		(v) => v.recipient.publicKeySha256 === derHash(v.recipient.publicKeySpki),
		{ message: "Recipient DER hash mismatch" },
	);
export type RootRecipientObservation = z.infer<
	typeof rootRecipientObservationSchema
>;
export const platformRootRecipientEvidenceSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("platform-root-recipient-evidence"),
		purpose: z.literal("execution-root-transport"),
		audience: z.string().min(1).max(256),
		platformIssuerId: f.issuerId,
		keyId: f.keyId,
		keyRevision: f.keyRevision,
		registryRevision: f.registryRevision,
		backendDeploymentId: f.issuerId,
		observation: rootRecipientObservationSchema,
		observationHash: f.contentHash,
		controllerRegistrationId: f.idempotencyKey,
		registrationRevision: f.issuerRevision,
		providerObservationReceiptId: f.idempotencyKey,
		issuedAt: f.issuedAt,
		expiresAt: f.expiresAt,
		signature,
	})
	.strict()
	.refine(
		(v) =>
			v.audience === `ploy:root-transport:${v.backendDeploymentId}:v1` &&
			v.observationHash === hash("root-recipient-observation", v.observation) &&
			v.issuedAt >= v.observation.observedAt &&
			v.expiresAt > v.issuedAt &&
			v.expiresAt <= v.observation.observedAt + 30000 &&
			v.expiresAt <= v.observation.target.originalExecutionExpiresAt,
		{ message: "Invalid recipient evidence scope or original window" },
	);
export type PlatformRootRecipientEvidence = z.infer<
	typeof platformRootRecipientEvidenceSchema
>;
export const rootTransportContextSchema = z
	.object({
		protocol: z.literal("ploy-root-transport:v1"),
		purpose: z.literal("root-control-read"),
		target: rootBootTargetSchema,
		rootProcess: processSchema,
		registration: z
			.object({
				controllerRegistrationId: f.idempotencyKey,
				registrationRevision: f.issuerRevision,
				backendDeploymentId: f.issuerId,
			})
			.strict(),
		recipientPublicKeySha256: f.contentHash,
		provisionId: f.idempotencyKey,
		operatorOrigin: z
			.string()
			.max(2048)
			.refine((v) => {
				try {
					const u = new URL(v);
					return (
						u.protocol === "https:" &&
						u.origin === v &&
						!u.username &&
						!u.password &&
						!u.search &&
						!u.hash &&
						u.pathname === "/"
					);
				} catch {
					return false;
				}
			}),
	})
	.strict();
export type RootTransportContext = z.infer<typeof rootTransportContextSchema>;
export const rootTransportEnvelopeSchema = z
	.object({
		version: z.literal(1),
		authorityClass: z.literal("root-transport-envelope"),
		context: rootTransportContextSchema,
		recipientEvidenceHash: f.contentHash,
		algorithm: z.literal("X25519-HKDF-SHA256-AES-256-GCM"),
		senderPublicKeySpki: spki,
		nonce: bytes(12),
		ciphertext: bytes(32),
		tag: bytes(16),
	})
	.strict();
export type RootTransportEnvelope = z.infer<typeof rootTransportEnvelopeSchema>;
function invalid(): never {
	throw new ExecutionAuthorityError("EXECUTION_ROOT_TRANSPORT_INVALID");
}
function data(raw: unknown): unknown {
	if (typeof raw === "string" && Buffer.byteLength(raw) > 65536) {
		return invalid();
	}
	const v = typeof raw === "string" ? parseExecutionJson(raw) : raw;
	if (executionSignedBytes(v).length > 65536) {
		return invalid();
	}
	return v;
}
function same(a: unknown, b: unknown) {
	return executionSignedBytes(a).equals(executionSignedBytes(b));
}
function hash(
	domain: "root-recipient-observation" | "platform-root-recipient-evidence",
	value: unknown,
): string {
	return createHash("sha256")
		.update(
			executionSignedBytes({ domain: `ploy-execution:${domain}:v1`, value }),
		)
		.digest("hex");
}
function publicKey(value: string): KeyObject {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{40,128}$/.test(value)) {
		return invalid();
	}
	const der = Buffer.from(value, "base64url");
	if (der.toString("base64url") !== value) {
		return invalid();
	}
	const key = createPublicKey({ key: der, type: "spki", format: "der" });
	if (
		key.asymmetricKeyType !== "x25519" ||
		!key.export({ type: "spki", format: "der" }).equals(der)
	) {
		return invalid();
	}
	return key;
}
function derHash(value: string) {
	publicKey(value);
	return createHash("sha256")
		.update(Buffer.from(value, "base64url"))
		.digest("hex");
}
export function rootRecipientPublicKeySpki(key: KeyObject): string {
	const value = (key.type === "public" ? key : createPublicKey(key))
		.export({ type: "spki", format: "der" })
		.toString("base64url");
	publicKey(value);
	return value;
}
export function rootRecipientObservationHash(raw: unknown): string {
	return hash(
		"root-recipient-observation",
		rootRecipientObservationSchema.parse(data(raw)),
	);
}
export function rootRecipientEvidenceHash(raw: unknown): string {
	return hash(
		"platform-root-recipient-evidence",
		platformRootRecipientEvidenceSchema.parse(data(raw)),
	);
}
export function rootRecipientPublicKeyHash(value: string): string {
	return derHash(value);
}
/** Signing primitive ONLY. Actual provider observation/registration producer is deliberately absent. */
export function signPlatformRootRecipientEvidence(
	raw: unknown,
	privateKey: string,
): PlatformRootRecipientEvidence {
	try {
		const input = data(raw);
		if (
			!input ||
			typeof input !== "object" ||
			Array.isArray(input) ||
			"signature" in input ||
			privateKey.length > 4096
		) {
			return invalid();
		}
		const value = platformRootRecipientEvidenceSchema.parse({
				...input,
				signature: "A".repeat(86),
			}),
			key = createPrivateKey(privateKey);
		if (key.asymmetricKeyType !== "ed25519") {
			return invalid();
		}
		const { signature: _signature, ...body } = value;
		value.signature = sign(null, executionSignedBytes(body), key).toString(
			"base64url",
		);
		return platformRootRecipientEvidenceSchema.parse(value);
	} catch {
		return invalid();
	}
}
export function verifyPlatformRootRecipientEvidence(
	raw: unknown,
	rawExpected: RootTransportContext,
	rawReady: ControllerReadyEvidence,
	rawTrust: ExecutionRegistrationPublicTrust,
	now: number,
): PlatformRootRecipientEvidence {
	try {
		const evidence = platformRootRecipientEvidenceSchema.parse(data(raw)),
			expected = rootTransportContextSchema.parse(data(rawExpected)),
			ready = controllerReadyEvidenceSchema.parse(data(rawReady));
		executionSignedBytes(rawTrust);
		const trust = executionRegistrationPublicTrustSchema.parse(rawTrust),
			o = evidence.observation,
			s = ready.subject;
		const target = {
			organizationId: s.organizationId,
			projectId: s.projectId,
			allocationId: s.allocationId,
			attemptId: s.attemptId,
			epoch: s.epoch,
			bootId: s.bootId,
			physicalSandboxId: s.physicalSandboxId,
			assignedScopeHash: s.assignedScopeHash,
			platformControllerSha256: ready.platformControllerSha256,
			rootBootId: s.rootBootId,
			controllerInstanceId: s.controllerInstanceId,
			originalExecutionExpiresAt: s.executionExpiresAt,
		};
		if (
			!Number.isSafeInteger(now) ||
			now < evidence.issuedAt ||
			ready.observedAt > now ||
			ready.observedAt > o.observedAt ||
			evidence.issuedAt < ready.observedAt ||
			now >= evidence.expiresAt ||
			!same(target, expected.target) ||
			!same(o.target, expected.target) ||
			!same(o.rootProcess, expected.rootProcess) ||
			o.recipient.publicKeySha256 !== expected.recipientPublicKeySha256 ||
			o.recipient.provisionId !== expected.provisionId ||
			evidence.controllerRegistrationId !== s.controllerRegistrationId ||
			evidence.registrationRevision !== ready.registrationRevision ||
			expected.registration.controllerRegistrationId !==
				evidence.controllerRegistrationId ||
			expected.registration.registrationRevision !==
				evidence.registrationRevision ||
			expected.registration.backendDeploymentId !==
				evidence.backendDeploymentId ||
			evidence.backendDeploymentId !== trust.backendDeploymentId ||
			ready.backendDeploymentId !== trust.backendDeploymentId ||
			s.organizationId !== trust.organizationId ||
			s.projectId !== trust.projectId ||
			s.trustedBackendOwnerId !== trust.trustedBackendOwnerId ||
			s.backendPrincipalId !== trust.backendPrincipalId ||
			s.allocationIssuerId !== trust.allocationIssuerId
		) {
			return invalid();
		}
		const identities = new Set<string>(),
			active = new Set<string>();
		for (const k of trust.keys) {
			const id = JSON.stringify([
					k.issuerId,
					k.keyId,
					k.keyRevision,
					k.registryRevision,
				]),
				name = JSON.stringify([k.issuerId, k.keyId]);
			if (
				identities.has(id) ||
				(k.status === "active" && active.has(name)) ||
				trust.keys.some(
					(other) => other.publicKey === k.publicKey && other.role !== k.role,
				)
			) {
				return invalid();
			}
			identities.add(id);
			if (k.status === "active") {
				active.add(name);
			}
		}
		for (const value of [ready, evidence]) {
			const keys = trust.keys.filter(
				(k) =>
					k.role === "controller-evidence" &&
					k.status === "active" &&
					k.issuerId === value.platformIssuerId &&
					k.keyId === value.keyId &&
					k.keyRevision === value.keyRevision &&
					k.registryRevision === value.registryRevision,
			);
			const { signature, ...body } = value;
			if (
				keys.length !== 1 ||
				!verifyExecutionSignature(body, signature, keys[0].publicKey)
			) {
				return invalid();
			}
		}
		return evidence;
	} catch {
		return invalid();
	}
}
export function rootTransportEnvelopeAad(
	rawContext: RootTransportContext,
	recipientEvidenceHash: string,
	senderPublicKeySpki: string,
): Buffer {
	const context = rootTransportContextSchema.parse(data(rawContext));
	f.contentHash.parse(recipientEvidenceHash);
	return executionSignedBytes({
		domain: "ploy-execution:root-transport-envelope:v1",
		value: {
			context,
			recipientEvidenceHash,
			senderPublicKeySha256: derHash(senderPublicKeySpki),
		},
	});
}
function keyMaterial(privateKey: KeyObject, peer: string, aad: Buffer): Buffer {
	if (
		privateKey.type !== "private" ||
		privateKey.asymmetricKeyType !== "x25519"
	) {
		return invalid();
	}
	const shared = diffieHellman({ privateKey, publicKey: publicKey(peer) });
	try {
		if (shared.length !== 32 || shared.equals(Buffer.alloc(32))) {
			return invalid();
		}
		return Buffer.from(
			hkdfSync(
				"sha256",
				shared,
				Buffer.alloc(32),
				createHash("sha256").update(aad).digest(),
				32,
			),
		);
	} finally {
		shared.fill(0);
	}
}
export interface RootTransportFixtureMaterial {
	senderPrivateKey: KeyObject;
	nonce: Uint8Array;
}
/** Pure host crypto only. Optional material is for PUBLIC synthetic cross-vectors; actual producers MUST generate fresh material. */
export function sealRootTransportTicket(
	ticket: Uint8Array,
	expected: RootTransportContext,
	rawEvidence: unknown,
	ready: ControllerReadyEvidence,
	trust: ExecutionRegistrationPublicTrust,
	now: number,
	fixtureMaterial?: RootTransportFixtureMaterial,
): RootTransportEnvelope {
	let plaintext: Buffer | undefined, derived: Buffer | undefined;
	try {
		const context = rootTransportContextSchema.parse(data(expected)),
			evidence = verifyPlatformRootRecipientEvidence(
				rawEvidence,
				context,
				ready,
				trust,
				now,
			);
		if (!(ticket instanceof Uint8Array) || ticket.byteLength !== 32) {
			return invalid();
		}
		plaintext = Buffer.from(ticket);
		const senderPrivateKey =
			fixtureMaterial?.senderPrivateKey ??
			generateKeyPairSync("x25519").privateKey;
		const senderPublicKeySpki = rootRecipientPublicKeySpki(senderPrivateKey),
			evidenceHash = rootRecipientEvidenceHash(evidence),
			aad = rootTransportEnvelopeAad(
				context,
				evidenceHash,
				senderPublicKeySpki,
			);
		const nonce = fixtureMaterial
			? Buffer.from(fixtureMaterial.nonce)
			: randomBytes(12);
		if (nonce.length !== 12) {
			return invalid();
		}
		derived = keyMaterial(
			senderPrivateKey,
			evidence.observation.recipient.publicKeySpki,
			aad,
		);
		const cipher = createCipheriv("aes-256-gcm", derived, nonce);
		cipher.setAAD(aad);
		const ciphertext = Buffer.concat([
			cipher.update(plaintext),
			cipher.final(),
		]);
		return rootTransportEnvelopeSchema.parse({
			version: 1,
			authorityClass: "root-transport-envelope",
			context,
			recipientEvidenceHash: evidenceHash,
			algorithm: "X25519-HKDF-SHA256-AES-256-GCM",
			senderPublicKeySpki,
			nonce: nonce.toString("base64url"),
			ciphertext: ciphertext.toString("base64url"),
			tag: cipher.getAuthTag().toString("base64url"),
		});
	} catch {
		return invalid();
	} finally {
		plaintext?.fill(0);
		derived?.fill(0);
	}
}
/** Pure decrypt primitive ONLY. Caller must additionally retain the original Root challenge wall/monotonic window through fsync; no install/permit is supplied here. */
export function openRootTransportTicket(
	raw: unknown,
	expected: RootTransportContext,
	rawEvidence: unknown,
	ready: ControllerReadyEvidence,
	trust: ExecutionRegistrationPublicTrust,
	recipientPrivateKey: KeyObject,
	now: number,
): Buffer {
	let derived: Buffer | undefined, plaintext: Buffer | undefined;
	try {
		const envelope = rootTransportEnvelopeSchema.parse(data(raw)),
			context = rootTransportContextSchema.parse(data(expected)),
			evidence = verifyPlatformRootRecipientEvidence(
				rawEvidence,
				context,
				ready,
				trust,
				now,
			);
		if (
			!same(envelope.context, context) ||
			envelope.recipientEvidenceHash !== rootRecipientEvidenceHash(evidence) ||
			rootRecipientPublicKeySpki(recipientPrivateKey) !==
				evidence.observation.recipient.publicKeySpki
		) {
			return invalid();
		}
		const aad = rootTransportEnvelopeAad(
			context,
			envelope.recipientEvidenceHash,
			envelope.senderPublicKeySpki,
		);
		derived = keyMaterial(
			recipientPrivateKey,
			envelope.senderPublicKeySpki,
			aad,
		);
		const decipher = createDecipheriv(
			"aes-256-gcm",
			derived,
			Buffer.from(envelope.nonce, "base64url"),
		);
		decipher.setAAD(aad);
		decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
		const first = decipher.update(
			Buffer.from(envelope.ciphertext, "base64url"),
		);
		try {
			plaintext = Buffer.concat([first, decipher.final()]);
		} finally {
			first.fill(0);
		}
		if (plaintext.length !== 32) {
			return invalid();
		}
		const result = plaintext;
		plaintext = undefined;
		return result;
	} catch {
		return invalid();
	} finally {
		derived?.fill(0);
		plaintext?.fill(0);
	}
}
