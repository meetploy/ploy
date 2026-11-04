import { createPrivateKey } from "node:crypto";

import {
	rootRecipientPublicKeySpki,
	rootRecipientPublicKeyHash,
	rootRecipientObservationHash,
	signPlatformRootRecipientEvidence,
} from "@/execution-root-transport.js";

import { executionControlUseFixture } from "./execution-control-use.fixture.js";

import type { RootTransportContext } from "@/execution-root-transport.js";
/** PUBLIC SYNTHETIC transport recipient/sender seeds; NEVER enroll or configure in a runtime. */
export function rootTransportFixture() {
	const f = executionControlUseFixture(),
		ready = f.heldRequest.assertion.pin.subject.controllerReadyEvidence,
		s = ready.subject;
	const key = (seed: number) =>
		createPrivateKey({
			key: Buffer.concat([
				Buffer.from("302e020100300506032b656e04220420", "hex"),
				Buffer.alloc(32, seed),
			]),
			type: "pkcs8",
			format: "der",
		});
	const recipientPrivateKey = key(0x71),
		senderPrivateKey = key(0x72),
		publicKeySpki = rootRecipientPublicKeySpki(recipientPrivateKey),
		publicKeySha256 = rootRecipientPublicKeyHash(publicKeySpki);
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
	const observation = {
		version: 1,
		authorityClass: "root-recipient-observation",
		challenge: Buffer.alloc(32, 0x70).toString("base64url"),
		target,
		rootProcess: { pid: 1234, startTicks: "4567" },
		recipient: {
			algorithm: "X25519",
			publicKeySpki,
			publicKeySha256,
			provisionId: "PUBLIC-SYNTHETIC-provision",
		},
		observedAt: 2250,
	};
	const context: RootTransportContext = {
		protocol: "ploy-root-transport:v1",
		purpose: "root-control-read",
		target,
		rootProcess: observation.rootProcess,
		registration: {
			controllerRegistrationId: s.controllerRegistrationId,
			registrationRevision: ready.registrationRevision,
			backendDeploymentId: f.trust.backendDeploymentId,
		},
		recipientPublicKeySha256: publicKeySha256,
		provisionId: observation.recipient.provisionId,
		operatorOrigin: "https://ploy.invalid",
	};
	const input = {
		version: 1,
		authorityClass: "platform-root-recipient-evidence",
		purpose: "execution-root-transport",
		audience: `ploy:root-transport:${f.trust.backendDeploymentId}:v1`,
		platformIssuerId: ready.platformIssuerId,
		keyId: ready.keyId,
		keyRevision: ready.keyRevision,
		registryRevision: ready.registryRevision,
		backendDeploymentId: f.trust.backendDeploymentId,
		observation,
		observationHash: rootRecipientObservationHash(observation),
		controllerRegistrationId: context.registration.controllerRegistrationId,
		registrationRevision: context.registration.registrationRevision,
		providerObservationReceiptId: "PUBLIC-SYNTHETIC-owned-provider-observation",
		issuedAt: 2251,
		expiresAt: 3250,
	};
	const evidence = signPlatformRootRecipientEvidence(
		input,
		f.evidencePrivateKey,
	);
	const ticket = Buffer.alloc(32, 0xa5),
		material = { senderPrivateKey, nonce: Buffer.alloc(12, 0x73) };
	return {
		context,
		evidence,
		input,
		ready,
		trust: f.trust,
		ticket,
		material,
		recipientPrivateKey,
		senderPrivateKey,
		evidencePrivateKey: f.evidencePrivateKey,
		now: 2260,
	};
}
