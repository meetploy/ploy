import { describe, expect, test } from "vitest";

import {
	assertLeaseStopReceipt,
	executionLeaseScopeHash,
	remainingLeaseTtlSeconds,
	validateExecutionLease,
	type ExecutionLeaseAuthority,
	type ExecutionLeaseBinding,
} from "./execution-lease.js";
import {
	openPrivateProfile,
	privateProfileDirectory,
	sealPrivateProfile,
	validateProfilePayload,
	type PrivateProfileBinding,
} from "./private-profile.js";

const now = 2_000_000_000_000;
const profile: PrivateProfileBinding = {
	profileId: "profile",
	organizationId: "org",
	projectId: "project",
	ownerId: "owner",
	ownerIssuer: "https://identity.example",
	ownerSubject: "subject",
	tenantId: "tenant",
	connectionId: "connection",
	family: "codex",
	provider: "openai",
	providerIssuer: "https://provider.example",
	providerAccountHash: "a".repeat(64),
	version: 1,
	generation: 1,
	expiresAt: now + 3_600_000,
};
const payload = {
	files: [
		{
			name: "auth.json",
			contentBase64: Buffer.from("dummy-private-access-only").toString(
				"base64",
			),
		},
	],
};
const key = Buffer.alloc(32, 1);
const lease: ExecutionLeaseBinding = {
	...profile,
	leaseId: "lease",
	leaseEpoch: 1,
	taskId: "task",
	attemptId: "attempt",
	epoch: 1,
	sandboxId: "sandbox",
	expiresAt: profile.expiresAt - 60_000,
	revokedAt: null,
};
const authority: ExecutionLeaseAuthority = {
	profile,
	profileRevokedAt: null,
	connectionRevokedAt: null,
	connectionGeneration: 1,
	sandboxId: "sandbox",
	taskId: "task",
	attemptId: "attempt",
	epoch: 1,
	leaseEpoch: 1,
};
describe("private profiles", () => {
	test("seals fresh randomized ciphertext and never accepts plaintext", () => {
		const a = sealPrivateProfile(profile, payload, key),
			b = sealPrivateProfile(profile, payload, key);
		expect(a).not.toBe(b);
		expect(a).not.toContain(payload.files[0].contentBase64);
		expect(openPrivateProfile(profile, a, [Buffer.alloc(32, 2), key])).toEqual(
			payload,
		);
		expect(() =>
			openPrivateProfile(profile, JSON.stringify(payload), [key]),
		).toThrow("PROFILE_AUTHENTICATION_FAILED");
	});
	test.each([
		"profileId",
		"projectId",
		"ownerId",
		"connectionId",
		"family",
		"provider",
		"version",
		"generation",
		"expiresAt",
	] as const)("authenticates %s against substitution", (field) => {
		const envelope = sealPrivateProfile(profile, payload, key);
		const altered = {
			...profile,
			[field]:
				typeof profile[field] === "number"
					? Number(profile[field]) + 1
					: "other",
		};
		expect(() => openPrivateProfile(altered, envelope, [key])).toThrow(
			"PROFILE_AUTHENTICATION_FAILED",
		);
	});
	test("rejects wrong keys and modified ciphertext without secret diagnostics", () => {
		const envelope = sealPrivateProfile(profile, payload, key);
		expect(() =>
			openPrivateProfile(profile, envelope, [Buffer.alloc(32, 3)]),
		).toThrow("PROFILE_AUTHENTICATION_FAILED");
		expect(() =>
			openPrivateProfile(profile, envelope.slice(0, -4) + "AAAA", [key]),
		).toThrow("PROFILE_AUTHENTICATION_FAILED");
	});
	test.each([
		"../auth.json",
		"/auth.json",
		"a/b",
		"a\\b",
		"..",
		".",
		"-auth",
		"a\njson",
	])("rejects unsafe file %j", (name) => {
		expect(() =>
			validateProfilePayload({ files: [{ ...payload.files[0], name }] }),
		).toThrow("PROFILE_INVALID");
	});
	test("rejects duplicate, empty, noncanonical and oversized files", () => {
		for (const files of [
			[],
			[payload.files[0], payload.files[0]],
			[{ name: "auth.json", contentBase64: "" }],
			[{ name: "auth.json", contentBase64: "YQ" }],
			[
				{
					name: "auth.json",
					contentBase64: Buffer.alloc(65537).toString("base64"),
				},
			],
		]) {
			expect(() => validateProfilePayload({ files })).toThrow(
				"PROFILE_INVALID",
			);
		}
	});
	test("uses only a fixed installation root", () => {
		expect(privateProfileDirectory("profile-1")).toBe(
			"/run/ploy/private-profiles/profile-1",
		);
		expect(() => privateProfileDirectory("../profile")).toThrow(
			"PROFILE_INVALID",
		);
	});
});
describe("absolute execution leases", () => {
	test("accepts a fully bound unexpired lease", () => {
		expect(() => validateExecutionLease(lease, authority, now)).not.toThrow();
	});
	test.each([
		"projectId",
		"ownerId",
		"connectionId",
		"profileId",
		"family",
		"provider",
		"version",
		"generation",
		"taskId",
		"attemptId",
		"epoch",
		"leaseEpoch",
		"sandboxId",
	] as const)("rejects substituted %s", (field) => {
		expect(() =>
			validateExecutionLease(
				{
					...lease,
					[field]:
						typeof lease[field] === "number"
							? Number(lease[field]) + 1
							: "other",
				},
				authority,
				now,
			),
		).toThrow();
	});
	test("fences connection revocation even when no local lease rows remain", () => {
		expect(() =>
			validateExecutionLease(
				lease,
				{ ...authority, connectionGeneration: 2 },
				now,
			),
		).toThrow("LEASE_REVOKED");
		expect(() =>
			validateExecutionLease(
				lease,
				{ ...authority, connectionRevokedAt: now },
				now,
			),
		).toThrow("LEASE_REVOKED");
		expect(() =>
			validateExecutionLease(
				lease,
				{ ...authority, profileRevokedAt: now },
				now,
			),
		).toThrow("LEASE_REVOKED");
		expect(() =>
			validateExecutionLease({ ...lease, revokedAt: now }, authority, now),
		).toThrow("LEASE_REVOKED");
	});
	test("expiry is exclusive and never extends to credential expiry", () => {
		expect(() =>
			validateExecutionLease(lease, authority, lease.expiresAt),
		).toThrow("LEASE_EXPIRED");
		expect(() =>
			validateExecutionLease(
				{ ...lease, expiresAt: profile.expiresAt },
				authority,
				now,
			),
		).toThrow("LEASE_INVALID");
	});
	test("create/resume provider TTL is always clipped down to remaining seconds", () => {
		expect(remainingLeaseTtlSeconds(now + 10_999, now, 86400)).toBe(10);
		expect(remainingLeaseTtlSeconds(now + 10_999, now + 5000, 86400)).toBe(5);
		expect(remainingLeaseTtlSeconds(now + 10_999, now, 2)).toBe(2);
		for (const end of [now, now + 999, NaN, Infinity]) {
			expect(() => remainingLeaseTtlSeconds(end, now)).toThrow();
		}
		expect(() => remainingLeaseTtlSeconds(now + 10_000, now, 0)).toThrow(
			"LEASE_INVALID",
		);
	});
	test("matches the Phantom ordered scope digest", () => {
		expect(executionLeaseScopeHash(lease)).toMatch(/^[a-f0-9]{64}$/);
		expect(executionLeaseScopeHash({ ...lease, epoch: 2 })).not.toBe(
			executionLeaseScopeHash(lease),
		);
	});
	test("requires every stop assurance and never confuses an ACL with a mount", () => {
		const receipt = {
			sandboxId: "sandbox",
			leaseId: "lease",
			scopeHash: "a".repeat(64),
			stopped: true,
			descendantsStopped: true,
			profileRemoved: true,
			fenceInstalled: true,
			protectionKind: "root-owned-file" as const,
		};
		expect(() => assertLeaseStopReceipt(receipt)).not.toThrow();
		for (const flag of [
			"stopped",
			"descendantsStopped",
			"profileRemoved",
			"fenceInstalled",
		] as const) {
			expect(() =>
				assertLeaseStopReceipt({ ...receipt, [flag]: false }),
			).toThrow("REVOCATION_INCOMPLETE");
		}
		expect(() =>
			assertLeaseStopReceipt({ ...receipt, protectionKind: "readonly-mount" }),
		).toThrow("REVOCATION_INCOMPLETE");
		expect(() =>
			assertLeaseStopReceipt({
				...receipt,
				protectionKind: "readonly-mount",
				mountDetached: true,
			}),
		).not.toThrow();
	});
});
test.each([
	"organizationId",
	"ownerIssuer",
	"ownerSubject",
	"tenantId",
	"providerIssuer",
	"providerAccountHash",
] as const)("authenticates external identity binding %s", (field) => {
	const envelope = sealPrivateProfile(profile, payload, key);
	expect(() =>
		openPrivateProfile({ ...profile, [field]: "other" }, envelope, [key]),
	).toThrow("PROFILE_AUTHENTICATION_FAILED");
});
test("profile reinstall generation is separate from canonical connection version", () => {
	const generationProfile = { ...profile, generation: 7 };
	const generationLease = { ...lease, generation: 7 };
	expect(() =>
		validateExecutionLease(
			generationLease,
			{ ...authority, profile: generationProfile },
			now,
		),
	).not.toThrow();
});
