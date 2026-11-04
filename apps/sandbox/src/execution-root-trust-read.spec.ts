import { createHash, generateKeyPairSync } from "node:crypto";

import { expect, it } from "vitest";

import {
	executionCanonicalHash,
	executionRegistrationPublicTrustSchema,
	executionSignedBytes,
} from "@meetploy/sandbox-core";

import {
	buildRootTrustReadRequest,
	verifyRootTrustReadReply,
	ROOT_TRUST_REPLY_BYTES,
	ROOT_TRUST_REQUEST_BYTES,
} from "./execution-root-trust-read.js";

function fixture() {
	const roles = [
		"platform-request",
		"controller-evidence",
		"operator-policy",
		"backend-response",
	] as const;
	const trust = executionRegistrationPublicTrustSchema.parse({
		backendDeploymentId: "backend",
		organizationId: "org",
		projectId: "project",
		trustedBackendOwnerId: "owner",
		backendPrincipalId: "principal",
		allocationIssuerId: "issuer",
		delegationHash: "d".repeat(64),
		keys: roles.map((role, i) => ({
			issuerId: "issuer",
			issuerRevision: 1,
			keyId: `key-${i}`,
			keyRevision: 1,
			registryRevision: 1,
			role,
			publicKey: generateKeyPairSync("ed25519")
				.publicKey.export({ type: "spki", format: "pem" })
				.toString(),
			backendDeploymentId: "backend",
			organizationId: "org",
			projectId: "project",
			delegationHash: "d".repeat(64),
			status: "active",
		})),
	});
	const context = {
		protocol: "ploy-root-transport:v1",
		purpose: "root-control-read",
		target: {
			organizationId: "org",
			projectId: "project",
			allocationId: "allocation",
			attemptId: "attempt",
			epoch: 2,
			bootId: "boot",
			physicalSandboxId: "_ploy:private-execution:v2:physical",
			assignedScopeHash: "a".repeat(64),
			platformControllerSha256: "b".repeat(64),
			rootBootId: "root-boot",
			controllerInstanceId: "controller",
			originalExecutionExpiresAt: 5000,
		},
		rootProcess: { pid: 123, startTicks: "456" },
		registration: {
			controllerRegistrationId: "registration",
			registrationRevision: 1,
			backendDeploymentId: "backend",
		},
		recipientPublicKeySha256: "c".repeat(64),
		provisionId: "provision",
		operatorOrigin: "https://ploy.invalid",
	};
	const input = {
			version: 1,
			authorityClass: "root-control-trust-request",
			context,
			nonce: Buffer.alloc(32, 7).toString("base64url"),
			issuedAt: 1000,
			expiresAt: 1250,
		},
		request = buildRootTrustReadRequest(input),
		reply = {
			version: 1,
			authorityClass: "root-control-trust-response",
			request,
			observedAt: 1010,
			expiresAt: 1200,
			trust,
		};
	return { input, request, reply, trust };
}
it("uses the exact frozen 7/6 fields and existing v2 hash preimage with v1 wire", () => {
	const f = fixture(),
		{ requestHash, ...query } = f.request;
	expect(Object.keys(f.request).sort()).toEqual([
		"authorityClass",
		"context",
		"expiresAt",
		"issuedAt",
		"nonce",
		"requestHash",
		"version",
	]);
	expect(
		Object.keys(
			verifyRootTrustReadReply(f.reply, f.request, f.trust, 1100),
		).sort(),
	).toEqual([
		"authorityClass",
		"expiresAt",
		"observedAt",
		"request",
		"trust",
		"version",
	]);
	expect(requestHash).toBe(
		executionCanonicalHash("root-control-trust-request", query),
	);
	expect(requestHash).toBe(
		createHash("sha256")
			.update(
				executionSignedBytes({
					domain: "ploy-execution:root-control-trust-request:v2",
					value: query,
				}),
			)
			.digest("hex"),
	);
	expect(
		verifyRootTrustReadReply(
			executionSignedBytes(f.reply).toString("utf8"),
			f.request,
			f.trust,
			1100,
		),
	).toEqual(f.reply);
});
it.each([999, 1200, 1250, NaN, Infinity, 1000.5])(
	"denies early/expired/noncanonical current time %s",
	(now) => {
		const f = fixture();
		expect(() =>
			verifyRootTrustReadReply(f.reply, f.request, f.trust, now),
		).toThrow();
	},
);
it("never accepts an echo, context, nonce, hash or clock window supplied by a different read", () => {
	const f = fixture();
	for (const change of [
		{ nonce: Buffer.alloc(32, 8).toString("base64url") },
		{ issuedAt: 1001 },
		{ expiresAt: 1249 },
	]) {
		const other = buildRootTrustReadRequest({ ...f.input, ...change });
		expect(() =>
			verifyRootTrustReadReply(
				{ ...f.reply, request: other },
				f.request,
				f.trust,
				1100,
			),
		).toThrow();
	}
	expect(() =>
		verifyRootTrustReadReply(
			{ ...f.reply, observedAt: 1101 },
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
	expect(() =>
		verifyRootTrustReadReply(
			{ ...f.reply, expiresAt: 1251 },
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
	expect(() =>
		verifyRootTrustReadReply(
			f.reply,
			{ ...f.request, requestHash: "0".repeat(64) },
			f.trust,
			1100,
		),
	).toThrow();
});
it("raw bounds precede parsing and canonical JCS rejects whitespace/duplicates", () => {
	const f = fixture(),
		raw = executionSignedBytes(f.reply).toString("utf8");
	expect(() =>
		verifyRootTrustReadReply(
			raw + " ".repeat(ROOT_TRUST_REPLY_BYTES),
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
	expect(() =>
		buildRootTrustReadRequest(
			executionSignedBytes(f.input).toString("utf8") +
				" ".repeat(ROOT_TRUST_REQUEST_BYTES),
		),
	).toThrow();
	expect(() =>
		verifyRootTrustReadReply(" " + raw, f.request, f.trust, 1100),
	).toThrow();
	expect(() =>
		verifyRootTrustReadReply(
			raw.replace("{", '{"version":1,'),
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
	for (const extra of [
		"signature",
		"purpose",
		"audience",
		"metadataOnly",
		"runtimeAvailable",
	]) {
		expect(() =>
			verifyRootTrustReadReply(
				{ ...f.reply, [extra]: "not-allowed" },
				f.request,
				f.trust,
				1100,
			),
		).toThrow();
	}
});
it("getter inputs execute nothing and request windows cannot extend beyond 250ms/allocation", () => {
	const f = fixture();
	let calls = 0;
	expect(() =>
		buildRootTrustReadRequest({
			...f.input,
			get nonce() {
				calls++;
				return f.input.nonce;
			},
		}),
	).toThrow();
	expect(calls).toBe(0);
	expect(() =>
		buildRootTrustReadRequest({ ...f.input, expiresAt: 1251 }),
	).toThrow();
	expect(() =>
		buildRootTrustReadRequest({
			...f.input,
			context: {
				...f.input.context,
				target: { ...f.input.context.target, originalExecutionExpiresAt: 1249 },
			},
		}),
	).toThrow();
	expect(() =>
		buildRootTrustReadRequest({ ...f.input, nonce: f.input.nonce + "=" }),
	).toThrow();
});
it.each([
	"backendDeploymentId",
	"organizationId",
	"projectId",
	"trustedBackendOwnerId",
	"backendPrincipalId",
	"allocationIssuerId",
	"delegationHash",
] as const)("current public metadata cannot replace protected %s", (field) => {
	const f = fixture(),
		changed = structuredClone(f.trust);
	changed[field] = field === "delegationHash" ? "e".repeat(64) : "foreign";
	if (
		[
			"backendDeploymentId",
			"organizationId",
			"projectId",
			"delegationHash",
		].includes(field)
	) {
		for (const key of changed.keys) {
			if (field === "backendDeploymentId") {
				key.backendDeploymentId = changed.backendDeploymentId;
			}
			if (field === "organizationId") {
				key.organizationId = changed.organizationId;
			}
			if (field === "projectId") {
				key.projectId = changed.projectId;
			}
			if (field === "delegationHash") {
				key.delegationHash = changed.delegationHash;
			}
		}
	}
	expect(() =>
		verifyRootTrustReadReply(
			{ ...f.reply, trust: changed },
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
});
it("current revisions and revoked statuses can differ without adopting another stable enrollment", () => {
	const f = fixture(),
		current = structuredClone(f.trust);
	for (const key of current.keys) {
		key.keyRevision++;
		key.registryRevision++;
	}
	current.keys[0].status = "revoked";
	expect(
		verifyRootTrustReadReply(
			{ ...f.reply, trust: current },
			f.request,
			f.trust,
			1100,
		).trust,
	).toEqual(current);
});
it("active key ambiguity and cross-role public-key reuse deny", () => {
	const f = fixture(),
		duplicate = structuredClone(f.trust);
	duplicate.keys.push(structuredClone(duplicate.keys[0]));
	expect(() =>
		verifyRootTrustReadReply(
			{ ...f.reply, trust: duplicate },
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
	const reused = structuredClone(f.trust);
	reused.keys[1].publicKey = reused.keys[0].publicKey;
	expect(() =>
		verifyRootTrustReadReply(
			{ ...f.reply, trust: reused },
			f.request,
			f.trust,
			1100,
		),
	).toThrow();
});
it("context target and registration cannot select a different protected enrollment", () => {
	const f = fixture();
	for (const context of [
		{
			...f.input.context,
			registration: {
				...f.input.context.registration,
				backendDeploymentId: "foreign",
			},
		},
		{
			...f.input.context,
			target: { ...f.input.context.target, projectId: "foreign" },
		},
	]) {
		const request = buildRootTrustReadRequest({ ...f.input, context });
		expect(() =>
			verifyRootTrustReadReply({ ...f.reply, request }, request, f.trust, 1100),
		).toThrow();
	}
});
function largeValidEnrollment() {
	const f = fixture(),
		trust = structuredClone(f.trust);
	trust.backendDeploymentId = "b".repeat(200);
	trust.organizationId = "o".repeat(200);
	trust.projectId = "p".repeat(200);
	const originals = structuredClone(trust.keys);
	trust.keys = Array.from({ length: 64 }, (_, i) => ({
		...originals[i % 4],
		issuerId: "i".repeat(200),
		keyId: `key-${i}-`.padEnd(200, "k"),
		backendDeploymentId: trust.backendDeploymentId,
		organizationId: trust.organizationId,
		projectId: trust.projectId,
	}));
	const request = buildRootTrustReadRequest({
		...f.input,
		context: {
			...f.input.context,
			target: {
				...f.input.context.target,
				organizationId: trust.organizationId,
				projectId: trust.projectId,
			},
			registration: {
				...f.input.context.registration,
				backendDeploymentId: trust.backendDeploymentId,
			},
		},
	});
	const reply = { ...f.reply, request, trust },
		raw = executionSignedBytes(reply).toString("utf8");
	expect(Buffer.byteLength(raw)).toBeGreaterThan(65536);
	expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(ROOT_TRUST_REPLY_BYTES);
	expect(
		verifyRootTrustReadReply(raw, request, trust, 1100).trust.keys,
	).toHaveLength(64);
}
it(
	"legitimate existing public enrollment can exceed64KiB without an invented smaller transport cap",
	largeValidEnrollment,
);
function ambiguousTrust(
	mode: "active-revision" | "active-revoked" | "revoked-duplicate",
) {
	const f = fixture(),
		trust = structuredClone(f.trust),
		key = trust.keys[0];
	if (mode === "active-revision") {
		trust.keys.push({ ...key, keyRevision: key.keyRevision + 1 });
	}
	if (mode === "active-revoked") {
		trust.keys.push({ ...key, status: "revoked" });
	}
	if (mode === "revoked-duplicate") {
		key.status = "revoked";
		trust.keys.push({ ...key });
	}
	expect(() =>
		verifyRootTrustReadReply({ ...f.reply, trust }, f.request, f.trust, 1100),
	).toThrow();
}
it.each(["active-revision", "active-revoked", "revoked-duplicate"] as const)(
	"all-status identity and active logical identity cannot be ambiguous: %s",
	ambiguousTrust,
);
