import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import { hashBrokerSecret } from "./repository-broker-policy.js";
import {
	approveRepositoryConsent,
	configureBroker,
	startRepositoryConsent,
} from "./repository-broker.js";

const f = vi.hoisted(() => {
	const trace: string[] = [];
	const state = { consumed: false, stale: false, rejectConsume: false };
	const b = {
		id: "broker",
		projectId: "project",
		organizationId: "org",
		nativeClientId: "client",
		issuer: "http://localhost:4002",
		version: 1,
		enabled: true,
		publishEnabled: true,
	};
	const g = {
		id: "pending",
		brokerId: "broker",
		brokerVersion: 1,
		ownerUserId: "owner",
		clientId: "client",
		tenantId: "tenant",
		version: 1,
		permissions: ["read", "publish"],
		status: "pending",
		consentHash: "",
		consentExpiresAt: new Date(),
		expiresAt: new Date(),
	};
	const repo = {
		id: "internal-repo-row",
		userId: "owner",
		fullName: "owner/private",
		githubId: 99,
		githubInstallationId: "installation",
		private: true,
	};
	const installation = {
		id: "installation",
		userId: "owner",
		githubInstallationId: 42,
	};
	const tx = {
		query: {
			serviceRepositoryBroker: {
				findFirst: vi.fn(async () => (state.stale ? undefined : b)),
			},
		},
		update: vi.fn(() => ({
			set: (values: Record<string, unknown>) => ({
				where: () => ({
					returning: async () => {
						if (values.status === "revoked") {
							trace.push("revoke-prior-grants");
							return [{ id: "prior" }];
						}
						trace.push("consume-once");
						if (state.rejectConsume || state.consumed) {
							return [];
						}
						state.consumed = true;
						return [{ ...g, ...values }];
					},
				}),
			}),
		})),
	};
	const db = {
		query: {
			serviceRepositoryBroker: { findFirst: vi.fn(async () => b) },
			project: { findFirst: vi.fn(async () => ({ id: "project" })) },
			repositoryBrokerGrant: {
				findFirst: vi.fn(
					async ({ where }: { where: { ownerUserId?: string } }) =>
						!state.consumed && where.ownerUserId === "owner" ? g : undefined,
				),
			},
			repository: {
				findMany: vi.fn(async (_query: { where: { userId: string } }) => [
					repo,
				]),
			},
			githubInstallation: {
				findMany: vi.fn(async () => [installation]),
				findFirst: vi.fn(async () => installation),
			},
			repositoryBrokerLease: { findMany: vi.fn(async () => []) },
		},
		insert: vi.fn(() => ({
			values: (values: Record<string, unknown>) => ({
				returning: async () => [values],
			}),
		})),
		transaction: vi.fn(
			async (callback: (transaction: typeof tx) => Promise<unknown>) => {
				trace.push("begin");
				const consumed = state.consumed;
				try {
					const result = await callback(tx);
					trace.push("commit");
					return result;
				} catch (error) {
					state.consumed = consumed;
					trace.push("rollback");
					throw error;
				}
			},
		),
	};
	return { trace, state, b, g, repo, db };
});
vi.mock("@meetploy/db", () => ({
	db: f.db,
	sql: (text: TemplateStringsArray, ...values: unknown[]) => ({ text, values }),
	serviceRepositoryBroker: {},
	repositoryBrokerGrant: {},
	repositoryBrokerLease: {},
	ProjectStatus: { DELETED: "deleted" },
	RepositoryProvider: { GITHUB: "github" },
	RepositoryStatus: { ACTIVE: "active" },
}));
vi.mock("@meetploy/source", () => ({
	issueSelectedRepositoryCredential: vi.fn(),
	revokeSelectedRepositoryCredential: vi.fn(),
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: vi.fn(),
}));
const ticket = "t".repeat(43);
describe("one-use owner-selected connection consent", () => {
	beforeEach(() => {
		f.trace.length = 0;
		Object.assign(f.state, {
			consumed: false,
			stale: false,
			rejectConsume: false,
		});
		f.g.consentHash = hashBrokerSecret(ticket);
		f.g.consentExpiresAt = new Date(Date.now() + 300000);
		f.g.expiresAt = new Date(Date.now() + 3600000);
	});
	it("atomically supersedes old grants and returns canonical identity with explicit permissions", async () => {
		const selection = await approveRepositoryConsent(
			"pending",
			ticket,
			"owner",
			f.repo.id,
		);
		expect(f.trace).toEqual([
			"begin",
			"revoke-prior-grants",
			"consume-once",
			"commit",
		]);
		expect(selection.repository).toMatchObject({
			id: "github_99",
			permissions: ["read", "publish"],
		});
		expect(selection.binding.repositoryId).toBe("github_99");
		expect(selection.binding.authorizationId).toBe("pending");
		expect(JSON.stringify(selection)).not.toContain(ticket);
		expect(JSON.stringify(selection)).not.toContain(f.repo.id);
	});
	it("cannot consume the same browser ticket twice", async () => {
		await approveRepositoryConsent("pending", ticket, "owner", f.repo.id);
		await expect(
			approveRepositoryConsent("pending", ticket, "owner", f.repo.id),
		).rejects.toThrow("Consent");
		expect(f.trace.filter((v) => v === "commit")).toHaveLength(1);
	});
	it("does not revoke a newer connection when the broker changed", async () => {
		f.state.stale = true;
		await expect(
			approveRepositoryConsent("pending", ticket, "owner", f.repo.id),
		).rejects.toThrow("Service connection changed");
		expect(f.trace).toEqual(["begin", "rollback"]);
	});
	it("rolls back supersession if the one-use consume compare-and-swap loses", async () => {
		f.state.rejectConsume = true;
		await expect(
			approveRepositoryConsent("pending", ticket, "owner", f.repo.id),
		).rejects.toThrow("already been used");
		expect(f.trace.at(-1)).toBe("rollback");
		expect(f.state.consumed).toBe(false);
	});
	it("never uses another browser owner or an unselected repository", async () => {
		await expect(
			approveRepositoryConsent("pending", ticket, "other", f.repo.id),
		).rejects.toThrow("Consent");
		await expect(
			approveRepositoryConsent("pending", ticket, "owner", "another-row"),
		).rejects.toThrow();
		expect(f.trace).toHaveLength(0);
	});
});

describe("public owner consent without service organization membership", () => {
	beforeEach(() => {
		f.trace.length = 0;
		Object.assign(f.state, {
			consumed: false,
			stale: false,
			rejectConsume: false,
		});
		f.g.consentHash = hashBrokerSecret(ticket);
		f.g.consentExpiresAt = new Date(Date.now() + 300000);
		f.g.expiresAt = new Date(Date.now() + 3600000);
		f.repo.fullName = "customer-org/private";
		f.db.transaction.mockClear();
		f.db.query.githubInstallation.findMany.mockClear();
		f.db.query.repository.findMany
			.mockReset()
			.mockImplementation(async ({ where }) =>
				[
					f.repo,
					{
						...f.repo,
						id: "foreign-repo",
						userId: "foreign-owner",
						fullName: "another-org/private",
					},
				].filter((repo) => repo.userId === where.userId),
			);
		vi.mocked(assertOrganizationManager)
			.mockReset()
			.mockRejectedValue(
				new HTTPException(403, {
					message: "Not an operator organization member",
				}),
			);
	});
	afterEach(() => {
		vi.mocked(assertOrganizationManager).mockReset();
		f.repo.fullName = "owner/private";
		f.db.query.repository.findMany.mockReset().mockResolvedValue([f.repo]);
	});
	it("approves the nonmember owner's private repository in their own GitHub organization", async () => {
		const selection = await approveRepositoryConsent(
			"pending",
			ticket,
			"owner",
			f.repo.id,
		);
		expect(selection.repository).toMatchObject({
			id: "github_99",
			url: "https://github.com/customer-org/private.git",
			permissions: ["read", "publish"],
		});
		expect(selection.binding.identity.subject).toBe("owner");
		expect(f.db.query.repository.findMany).toHaveBeenCalledWith({
			where: { userId: "owner", provider: "github", status: "active" },
		});
		expect(f.db.query.githubInstallation.findMany).toHaveBeenCalledWith({
			where: { userId: "owner", deleted: false, suspendedAt: { isNull: true } },
		});
		expect(assertOrganizationManager).not.toHaveBeenCalled();
	});
	it("rejects another owner's repository even when it names an available installation", async () => {
		await expect(
			approveRepositoryConsent("pending", ticket, "owner", "foreign-repo"),
		).rejects.toMatchObject({ status: 403 });
		expect(f.db.transaction).not.toHaveBeenCalled();
		expect(f.trace).toHaveLength(0);
		expect(assertOrganizationManager).not.toHaveBeenCalled();
	});
	it("still requires organization-manager authority to provision service credentials", async () => {
		await expect(
			configureBroker("owner", f.b.organizationId, f.b.projectId, {
				nativeClientId: f.b.nativeClientId,
				nativeClientRevision: 1,
				serviceSecret: "s".repeat(43),
				enabled: false,
				publishEnabled: false,
			}),
		).rejects.toMatchObject({ status: 403 });
		expect(assertOrganizationManager).toHaveBeenCalledWith(
			"owner",
			f.b.organizationId,
		);
		expect(f.db.transaction).not.toHaveBeenCalled();
	});
});
describe("browser consent ticket lifetime", () => {
	const input = { tenantId: "tenant", permissions: ["read"], ttlSeconds: 3600 };
	it("keeps the five-minute ticket existing callers validate by default", async () => {
		const before = Date.now();
		const consent = await startRepositoryConsent(f.b as never, "owner", input);
		expect(consent.expiresAt - before).toBeGreaterThanOrEqual(300000);
		expect(consent.expiresAt - Date.now()).toBeLessThanOrEqual(300000);
	});
	it("issues a 30-minute ticket on request so a GitHub App install round trip fits", async () => {
		const before = Date.now();
		const consent = await startRepositoryConsent(f.b as never, "owner", {
			...input,
			consentTtlSeconds: 1800,
		});
		expect(consent.expiresAt - before).toBeGreaterThanOrEqual(1800000);
		expect(consent.expiresAt - Date.now()).toBeLessThanOrEqual(1800000);
		expect(consent.consentUrl).toMatch(
			/^http:\/\/localhost:4002\/repository-broker\/consent\/[0-9a-f-]{36}\?ticket=[A-Za-z0-9_-]{43}$/,
		);
	});
});
