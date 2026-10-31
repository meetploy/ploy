import { describe, expect, it } from "vitest";

import {
	assertLeasePermission,
	assertRepositoryGrant,
	canonicalGitHubUrl,
	equalBrokerSecret,
	gitBranch,
	hashBrokerSecret,
	leaseInput,
	taskScopeHash,
} from "./repository-broker-policy.js";

import type {
	BrokerPolicy,
	LeaseInput,
	OwnerGrant,
} from "./repository-broker-policy.js";

const b: BrokerPolicy = {
	id: "broker",
	projectId: "project",
	organizationId: "org",
	nativeClientId: "org_org_app",
	issuer: "https://api.example.test",
	version: 1,
	enabled: true,
	publishEnabled: true,
};
const g: OwnerGrant = {
	id: "grant",
	brokerId: b.id,
	brokerVersion: 1,
	ownerUserId: "owner",
	clientId: b.nativeClientId,
	tenantId: "tenant",
	repositoryId: "github_99",
	version: 1,
	permissions: ["read", "publish"],
	status: "active",
	expiresAt: new Date(Date.now() + 600000),
};
const input: LeaseInput = {
	tenantId: "tenant",
	identity: { issuer: b.issuer, subject: "owner" },
	repositoryId: "github_99",
	authorizationId: "grant",
	version: 1,
	taskId: "00000000-0000-4000-8000-000000000001",
	revision: "a".repeat(40),
	operation: "read",
	ttlSeconds: 120,
};
describe("repository broker boundary", () => {
	it("accepts only exact owner/project/client/repository/tenant/version/issuer binding", () => {
		expect(() => assertRepositoryGrant(b, g, input)).not.toThrow();
		for (const changed of [
			{ brokerId: "other" },
			{ brokerVersion: 2 },
			{ ownerUserId: "other" },
			{ clientId: "other" },
			{ tenantId: "other" },
			{ repositoryId: "other" },
			{ version: 2 },
			{ status: "revoked" },
			{ expiresAt: new Date(0) },
		]) {
			expect(() =>
				assertRepositoryGrant(b, { ...g, ...changed }, input),
			).toThrow();
		}
		for (const changed of [
			{ enabled: false },
			{ version: 2 },
			{ nativeClientId: "other" },
			{ issuer: "https://evil.test" },
			{ id: "other" },
		]) {
			expect(() =>
				assertRepositoryGrant({ ...b, ...changed }, g, input),
			).toThrow();
		}
	});
	it("rejects email or claimed tenant authority and extra fields", () => {
		expect(
			leaseInput.safeParse({
				...input,
				identity: { email: "owner@example.test" },
			}).success,
		).toBe(false);
		expect(
			leaseInput.safeParse({ ...input, ownerUserId: "owner" }).success,
		).toBe(false);
		expect(() =>
			assertRepositoryGrant(b, g, {
				...input,
				identity: { ...input.identity, subject: "attacker" },
			}),
		).toThrow();
	});
	it("requires independent read/publish permission and failclosed publishing", () => {
		const push = { ...input, operation: "push" as const };
		expect(() =>
			assertLeasePermission(b, { ...g, permissions: ["read"] }, push),
		).toThrow();
		expect(() =>
			assertLeasePermission({ ...b, publishEnabled: false }, g, push),
		).toThrow();
		expect(() =>
			assertLeasePermission(b, { ...g, permissions: ["publish"] }, input),
		).toThrow();
	});
	it("fences source/connection/owner changes for existing tasks", () => {
		for (const changed of [
			{ revision: "b".repeat(40) },
			{ version: 2 },
			{ authorizationId: "replacement" },
			{ repositoryId: "other" },
			{ tenantId: "other" },
			{ identity: { ...input.identity, subject: "other" } },
		]) {
			expect(taskScopeHash({ ...input, ...changed })).not.toBe(
				taskScopeHash(input),
			);
		}
	});
	it("requires typed explicit publication commands", () => {
		expect(leaseInput.safeParse({ ...input, operation: "push" }).success).toBe(
			false,
		);
		const command = {
			operation: "pr",
			commandId: input.taskId,
			expectedRevision: input.revision,
			expectedContentHash: "a".repeat(64),
			confirm: true,
			branch: "task/a",
			base: "main",
			title: "Change",
		};
		expect(
			leaseInput.safeParse({ ...input, operation: "pr", command }).success,
		).toBe(true);
		for (const patch of [
			{ confirm: false },
			{ base: "task/a" },
			{ title: undefined },
			{ branch: "--force" },
		]) {
			expect(
				leaseInput.safeParse({
					...input,
					operation: "pr",
					command: { ...command, ...patch },
				}).success,
			).toBe(false);
		}
	});
	it.each([
		"-option",
		"a..b",
		"a.lock",
		"a/.hidden",
		"a@{b",
		"a b",
		"a\\b",
		"a:b",
		"/a",
		"a/",
		"a//b",
		"a.",
		"@",
	])("rejects unsafe git branch %s", (branch) =>
		expect(gitBranch.safeParse(branch).success).toBe(false),
	);
	it("accepts ordinary nested branches and credential-free canonical HTTPS", () => {
		expect(gitBranch.safeParse("task/owner-change_1").success).toBe(true);
		expect(canonicalGitHubUrl("owner/repo")).toBe(
			"https://github.com/owner/repo.git",
		);
		expect(() => canonicalGitHubUrl("evil.test/user/repo")).toThrow();
		expect(() => canonicalGitHubUrl("owner/.. ")).toThrow();
	});
	it("caps admission lease but never claims provider token expiry", () => {
		expect(leaseInput.safeParse({ ...input, ttlSeconds: 121 }).success).toBe(
			false,
		);
		expect(leaseInput.safeParse(input).success).toBe(true);
	});
	it("hashes service secrets and compares fixed-length digests", () => {
		const digest = hashBrokerSecret("secret");
		expect(digest).not.toContain("secret");
		expect(equalBrokerSecret("secret", digest)).toBe(true);
		expect(equalBrokerSecret("other", digest)).toBe(false);
		expect(equalBrokerSecret("secret", "")).toBe(false);
	});
});
