import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it } from "vitest";

import { executionSignedBytes } from "./execution-authority.js";
import {
	openRootTransportTicket,
	sealRootTransportTicket,
	verifyPlatformRootRecipientEvidence,
	rootTransportEnvelopeAad,
	rootTransportContextSchema,
	rootRecipientPublicKeySpki,
	rootRecipientPublicKeyHash,
	rootRecipientObservationHash,
	signPlatformRootRecipientEvidence,
} from "./execution-root-transport.js";
import { rootTransportFixture } from "./testing/execution-root-transport.fixture.js";

function edit<T>(raw: T, path: string, value: unknown): T {
	const copy = structuredClone(raw),
		keys = path.split(".");
	let item = copy as Record<string, unknown>;
	for (const key of keys.slice(0, -1)) {
		item = item[key] as Record<string, unknown>;
	}
	item[keys[keys.length - 1]] = value;
	return copy;
}
function transportTests() {
	it("a validly signed future ready record cannot precede the actual recipient observation or current time", () => {
		const f = rootTransportFixture(),
			{ signature: _signature, ...body } = f.ready;
		for (const observedAt of [
			f.now + 1,
			f.evidence.observation.observedAt + 1,
		]) {
			const ready = { ...body, observedAt };
			const signed = {
				...ready,
				signature: sign(
					null,
					executionSignedBytes(ready),
					f.evidencePrivateKey,
				).toString("base64url"),
			};
			expect(() =>
				verifyPlatformRootRecipientEvidence(
					f.evidence,
					f.context,
					signed,
					f.trust,
					f.now,
				),
			).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		}
	});
	it("standalone SPKI helper rejects non-string input before coercing it", () => {
		const f = rootTransportFixture();
		let ran = false;
		const value = {
			toString() {
				ran = true;
				return f.evidence.observation.recipient.publicKeySpki;
			},
		};
		expect(() =>
			rootRecipientPublicKeyHash(value as unknown as string),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		expect(ran).toBe(false);
	});
	it("seals/decrypts exact32B through canonical X25519/HKDF32digest/AES-GCM without mutating caller plaintext", () => {
		const f = rootTransportFixture(),
			original = Buffer.from(f.ticket);
		expect(
			verifyPlatformRootRecipientEvidence(
				f.evidence,
				f.context,
				f.ready,
				f.trust,
				f.now,
			),
		).toEqual(f.evidence);
		const envelope = sealRootTransportTicket(
			f.ticket,
			f.context,
			f.evidence,
			f.ready,
			f.trust,
			f.now,
			f.material,
		);
		expect(f.ticket).toEqual(original);
		expect(
			openRootTransportTicket(
				JSON.stringify(envelope),
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toEqual(original);
		expect(
			JSON.stringify(envelope).includes(original.toString("base64url")),
		).toBe(false);
		expect(
			rootRecipientPublicKeySpki(createPublicKey(f.recipientPrivateKey)),
		).toBe(f.evidence.observation.recipient.publicKeySpki);
	});
	it("hashes a full long AAD to fixed32B KDF info rather than violating the Node1024B HKDF limit", () => {
		const f = rootTransportFixture(),
			context = {
				...f.context,
				operatorOrigin: `https://${Array(20).fill("a".repeat(60)).join(".")}.invalid`,
			};
		const envelope = sealRootTransportTicket(
			f.ticket,
			context,
			f.evidence,
			f.ready,
			f.trust,
			f.now,
			f.material,
		);
		expect(
			rootTransportEnvelopeAad(
				context,
				envelope.recipientEvidenceHash,
				envelope.senderPublicKeySpki,
			).length,
		).toBeGreaterThan(1024);
		expect(
			openRootTransportTicket(
				envelope,
				context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toEqual(f.ticket);
	});
	it.each([
		"context.provisionId",
		"context.target.rootBootId",
		"context.target.controllerInstanceId",
		"context.target.assignedScopeHash",
		"context.operatorOrigin",
		"recipientEvidenceHash",
		"nonce",
		"ciphertext",
		"tag",
	])("rejects altered %s without admitting another context", (path) => {
		const f = rootTransportFixture(),
			envelope = sealRootTransportTicket(
				f.ticket,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
				f.material,
			);
		const value = path.includes("Hash")
			? "f".repeat(64)
			: path === "nonce"
				? Buffer.alloc(12).toString("base64url")
				: path === "ciphertext"
					? Buffer.alloc(32).toString("base64url")
					: path === "tag"
						? Buffer.alloc(16).toString("base64url")
						: path === "context.operatorOrigin"
							? "https://other.invalid"
							: "other";
		expect(() =>
			openRootTransportTicket(
				edit(envelope, path, value),
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
	});
	it("a newly signed fresh evidence packet cannot renew an old envelope metadata window", () => {
		const f = rootTransportFixture(),
			envelope = sealRootTransportTicket(
				f.ticket,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
				f.material,
			);
		const observation = {
			...f.input.observation,
			challenge: Buffer.alloc(32, 9).toString("base64url"),
			observedAt: 2300,
		};
		const next = signPlatformRootRecipientEvidence(
			{
				...f.input,
				observation,
				observationHash: rootRecipientObservationHash(observation),
				issuedAt: 2301,
				expiresAt: 3300,
			},
			f.evidencePrivateKey,
		);
		expect(() =>
			openRootTransportTicket(
				envelope,
				f.context,
				next,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				2310,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
	});
	it.each([2250, 3250, 40000, NaN, 2260.5])(
		"rejects invalid/future/expired wall time %s",
		(now) => {
			const f = rootTransportFixture();
			expect(() =>
				sealRootTransportTicket(
					f.ticket,
					f.context,
					f.evidence,
					f.ready,
					f.trust,
					now,
				),
			).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		},
	);
	it("rejects revoked current controller keys and ambiguous active revisions", () => {
		const f = rootTransportFixture(),
			trust = structuredClone(f.trust),
			key = trust.keys.find((k) => k.role === "controller-evidence")!;
		key.status = "revoked";
		expect(() =>
			sealRootTransportTicket(
				f.ticket,
				f.context,
				f.evidence,
				f.ready,
				trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		key.status = "active";
		trust.keys.push({
			...key,
			keyRevision: key.keyRevision + 1,
			registryRevision: key.registryRevision + 1,
		});
		expect(() =>
			sealRootTransportTicket(
				f.ticket,
				f.context,
				f.evidence,
				f.ready,
				trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
	});
	it.each([
		"controllerRegistrationId",
		"registrationRevision",
		"providerObservationReceiptId",
		"signature",
	])("rejects changed signed recipient %s", (field) => {
		const f = rootTransportFixture(),
			value =
				field === "registrationRevision"
					? 2
					: field === "signature"
						? "A".repeat(86)
						: "different";
		expect(() =>
			sealRootTransportTicket(
				f.ticket,
				f.context,
				edit(f.evidence, field, value),
				f.ready,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
	});
	it("rejects Ed25519 substitutions, wrong private recipients and low-order agreement", () => {
		const f = rootTransportFixture(),
			envelope = sealRootTransportTicket(
				f.ticket,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
				f.material,
			);
		const ed = generateKeyPairSync("ed25519")
			.publicKey.export({ type: "spki", format: "der" })
			.toString("base64url");
		expect(() =>
			openRootTransportTicket(
				{ ...envelope, senderPublicKeySpki: ed },
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		expect(() =>
			openRootTransportTicket(
				envelope,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.senderPrivateKey,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		const zero = Buffer.concat([
				Buffer.from("302a300506032b656e032100", "hex"),
				Buffer.alloc(32),
			]).toString("base64url"),
			publicKeySha256 = rootRecipientPublicKeyHash(zero);
		const observation = {
			...f.input.observation,
			recipient: {
				...f.input.observation.recipient,
				publicKeySpki: zero,
				publicKeySha256,
			},
		};
		const evidence = signPlatformRootRecipientEvidence(
			{
				...f.input,
				observation,
				observationHash: rootRecipientObservationHash(observation),
			},
			f.evidencePrivateKey,
		);
		expect(() =>
			sealRootTransportTicket(
				f.ticket,
				{ ...f.context, recipientPublicKeySha256: publicKeySha256 },
				evidence,
				f.ready,
				f.trust,
				f.now,
				f.material,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
	});
	it.each([0, 31, 33, 1024])("rejects non-exact ticket length %s", (size) => {
		const f = rootTransportFixture();
		expect(() =>
			sealRootTransportTicket(
				Buffer.alloc(size),
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
	});
	it.each([
		"http://ploy.invalid",
		"https://user:password@ploy.invalid",
		"https://ploy.invalid/path",
		"https://ploy.invalid/",
		"https://ploy.invalid/?q=x",
	])("rejects non-pinned normalized HTTPS origin %s", (origin) => {
		const f = rootTransportFixture();
		expect(
			rootTransportContextSchema.safeParse({
				...f.context,
				operatorOrigin: origin,
			}).success,
		).toBe(false);
	});
	it("rejects duplicate raw JSON and getters before using private material", () => {
		const f = rootTransportFixture(),
			envelope = sealRootTransportTicket(
				f.ticket,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.now,
				f.material,
			);
		let ran = false;
		const duplicate = JSON.stringify(envelope).replace(
			'"version":1',
			'"version":1,"version":1',
		);
		expect(() =>
			openRootTransportTicket(
				duplicate,
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		expect(() =>
			openRootTransportTicket(
				{
					...envelope,
					get context() {
						ran = true;
						return f.context;
					},
				},
				f.context,
				f.evidence,
				f.ready,
				f.trust,
				f.recipientPrivateKey,
				f.now,
			),
		).toThrow("EXECUTION_ROOT_TRANSPORT_INVALID");
		expect(ran).toBe(false);
		expect(executionSignedBytes(envelope).length).toBeLessThan(65536);
	});
}
describe(
	"unexported pure Root ticket KEM, never provision/install/dispatch authority",
	transportTests,
);
