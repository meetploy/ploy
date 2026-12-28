import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	issueRepositoryLease,
	revokeRepositoryCommand,
	revokeRepositoryLease,
	createBrokerPullRequest,
} from "./repository-broker.js";

import type { LeaseInput } from "./repository-broker-policy.js";

vi.mock("./repository-broker-fence.js", () => ({
	db: f.db,
	withRepositoryBrokerConnection: async (
		_id: string,
		callback: (signal: AbortSignal) => Promise<unknown>,
	) => await callback(new AbortController().signal),
}));

const f = vi.hoisted(() => {
	type Row = Record<string, unknown>;
	const leases: Row[] = [];
	const events: string[] = [];
	const b = {
		id: "broker",
		organizationId: "org",
		projectId: "project",
		nativeClientId: "client",
		nativeClientRevision: 1,
		issuer: "http://localhost:4002",
		version: 1,
		enabled: true,
		publishEnabled: true,
		serviceTokenHash: "",
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	const g = {
		id: "grant",
		brokerId: "broker",
		brokerVersion: 1,
		ownerUserId: "owner",
		clientId: "client",
		tenantId: "tenant",
		repositoryId: "repo",
		providerRepositoryId: "github_99",
		repositorySnapshot: {
			githubId: 99,
			installationId: "installation",
			fullName: "owner/private",
		},
		version: 1,
		permissions: ["read", "publish"],
		status: "active",
		expiresAt: new Date(Date.now() + 600000),
	};
	const repo = {
		id: "repo",
		userId: "owner",
		githubId: 99,
		githubInstallationId: "installation",
		fullName: "owner/private",
		private: true,
		defaultBranch: "main",
	};
	const installation = {
		id: "installation",
		userId: "owner",
		githubInstallationId: 42,
		deleted: false,
		suspendedAt: null,
	};
	const matches = (r: Row, w: Row = {}) =>
		Object.entries(w).every(([k, v]) => {
			if (v && typeof v === "object") {
				const op = v as Row;
				if ("ne" in op) {
					return r[k] !== op.ne;
				}
				if ("eq" in op) {
					return r[k] === op.eq;
				}
				if ("isNull" in op) {
					return r[k] === null || r[k] === undefined;
				}
				if ("lte" in op) {
					return Number(r[k]) <= Number(op.lte);
				}
				if ("gt" in op) {
					return Number(r[k]) > Number(op.gt);
				}
			}
			return r[k] === v;
		});
	const leaseTable = {
		id: "lease.id",
		status: "lease.status",
		revokedAt: "lease.revokedAt",
		brokerId: "lease.brokerId",
		operation: "lease.operation",
		publicationStatus: "lease.publicationStatus",
		publicationResult: "lease.publicationResult",
	};
	const db = {
		transaction: vi.fn(
			async (
				callback: (tx: {
					execute: (query: unknown) => Promise<{ rows: unknown[] }>;
				}) => Promise<unknown>,
			) => await callback({ execute: async () => ({ rows: [] }) }),
		),
		query: {
			organization: {
				findFirst: vi.fn(async () => ({
					id: b.organizationId,
					status: "active",
				})),
			},
			nativeOauthClient: {
				findFirst: vi.fn(async () => ({
					clientId: b.nativeClientId,
					organizationId: b.organizationId,
					revision: b.nativeClientRevision,
					deletedAt: null,
				})),
			},
			serviceRepositoryBroker: { findFirst: vi.fn(async () => b) },
			project: { findFirst: vi.fn(async () => ({ id: "project" })) },
			repositoryBrokerGrant: { findFirst: vi.fn(async () => g) },
			repository: { findMany: vi.fn(async () => [repo]) },
			githubInstallation: {
				findMany: vi.fn(async () => [installation]),
				findFirst: vi.fn(async () => installation),
			},
			repositoryBrokerLease: {
				findFirst: vi.fn(async ({ where }: { where: Row }) =>
					leases.find((l) => matches(l, where)),
				),
				findMany: vi.fn(async ({ where }: { where: Row }) =>
					leases.filter((l) => matches(l, where)),
				),
			},
		},
		insert: vi.fn(() => ({
			values: (value: Row) => {
				const existing = leases.find(
					(l) =>
						(value.taskBindingKey &&
							value.taskBindingKey === l.taskBindingKey) ||
						(value.operationKey && value.operationKey === l.operationKey),
				);
				const inserted = existing
					? []
					: [
							{
								id: `lease-${leases.length}`,
								token: null,
								revokedAt: null,
								publicationStatus: null,
								publicationResult: null,
								credentialExpiryObserved: false,
								...value,
							},
						];
				if (inserted.length) {
					leases.push(...inserted);
					events.push(`persist:${value.status}`);
				}
				return {
					onConflictDoNothing: () => ({ returning: async () => inserted }),
					returning: async () => inserted,
				};
			},
		})),
		update: vi.fn(() => ({
			set: (value: Row) => ({
				where: (condition: { text: string; values: unknown[] }) => {
					const id = condition.values.find((v) =>
						leases.some((l) => l.id === v),
					);
					const rows = leases.filter(
						(l) =>
							l.id === id &&
							(!condition.text.includes("= 'pending'") ||
								l.status === "pending") &&
							(!condition.text.includes("IS NULL") ||
								condition.text.includes("= 'checking'") ||
								!condition.values.includes("lease.publicationStatus") ||
								l.publicationStatus === null) &&
							(!condition.text.includes("IS NULL") ||
								!condition.values.includes("lease.publicationResult") ||
								l.publicationResult === null),
					);
					rows.forEach((l) => Object.assign(l, value));
					events.push(`update:${value.status || "metadata"}`);
					const result = {
						returning: async () => rows,
						then: (resolve: (r: Row[]) => unknown) =>
							Promise.resolve(resolve(rows)),
						catch: (handler: (error: unknown) => unknown) =>
							Promise.resolve(rows).catch(handler),
					};
					return result;
				},
			}),
		})),
	};
	return {
		leases,
		events,
		b,
		g,
		repo,
		installation,
		db,
		leaseTable,
		mint: vi.fn(),
		revoke: vi.fn(),
		sql: (text: TemplateStringsArray, ...values: unknown[]) => ({
			text: text.join("?"),
			values,
		}),
	};
});
vi.mock("@meetploy/db", () => ({
	db: f.db,
	sql: f.sql,
	serviceRepositoryBroker: {},
	repositoryBrokerGrant: {},
	repositoryBrokerLease: f.leaseTable,
	ProjectStatus: { DELETED: "deleted" },
	RepositoryProvider: { GITHUB: "github" },
	RepositoryStatus: { ACTIVE: "active" },
}));
vi.mock("@/services/repository-access.js", () => ({
	getGitHubRepositoryAccess: vi.fn(async () => ({ push: true })),
	listGitHubRepositoryAccess: vi.fn(),
}));
vi.mock("@meetploy/source", () => ({
	issueSelectedRepositoryCredential: f.mint,
	revokeSelectedRepositoryCredential: f.revoke,
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: vi.fn(),
}));
const input: LeaseInput = {
	tenantId: "tenant",
	repositoryId: "github_99",
	authorizationId: "grant",
	version: 1,
	identity: { issuer: "http://localhost:4002", subject: "owner" },
	taskId: "00000000-0000-4000-8000-000000000001",
	revision: "a".repeat(40),
	operation: "read",
	ttlSeconds: 120,
};
describe("repository broker durable credential lifecycle", () => {
	beforeEach(() => {
		f.leases.length = 0;
		f.events.length = 0;
		f.g.status = "active";
		f.b.enabled = true;
		f.repo.fullName = "owner/private";
		f.mint.mockReset().mockImplementation(async () => {
			f.events.push("mint");
			return {
				token: "root-only-token",
				credentialExpiresAt: Date.now() + 3600000,
			};
		});
		f.revoke.mockReset().mockResolvedValue(true);
	});
	it("persists pending before mint, stores actual expiry and reuses same issuance", async () => {
		const first = await issueRepositoryLease(f.b, input);
		expect(f.events.indexOf("persist:pending")).toBeLessThan(
			f.events.indexOf("mint"),
		);
		expect(first.credentialExpiresAt).toBeGreaterThan(
			first.leaseExpiresAt + 3000000,
		);
		const second = await issueRepositoryLease(f.b, input);
		expect(second.grantId).toBe(first.grantId);
		expect(f.mint).toHaveBeenCalledTimes(1);
	});
	it("tombstones a command before issuance so a late request cannot mint", async () => {
		const command = {
			operation: "push" as const,
			commandId: "00000000-0000-4000-8000-000000000002",
			expectedRevision: input.revision,
			expectedContentHash: "b".repeat(64),
			confirm: true as const,
			branch: "task/change",
		};
		const result = await revokeRepositoryCommand(f.b, {
			...input,
			commandId: command.commandId,
		});
		expect(result.revoked).toBe(true);
		await expect(
			issueRepositoryLease(f.b, { ...input, operation: "push", command }),
		).rejects.toThrow("already attempted");
		expect(f.mint).not.toHaveBeenCalled();
	});
	it("refuses publish credentials for a command targeting the default branch", async () => {
		const command = {
			operation: "push" as const,
			commandId: "00000000-0000-4000-8000-000000000003",
			expectedRevision: input.revision,
			expectedContentHash: "b".repeat(64),
			confirm: true as const,
			branch: "main",
		};
		await expect(
			issueRepositoryLease(f.b, { ...input, operation: "push", command }),
		).rejects.toThrow("default branch");
		await expect(
			issueRepositoryLease(f.b, {
				...input,
				operation: "pr",
				command: {
					...command,
					operation: "pr",
					base: "release",
					title: "Self-targeted",
				},
			}),
		).rejects.toThrow("default branch");
		expect(f.mint).not.toHaveBeenCalled();
		expect(f.leases).toHaveLength(0);
	});
	it("tombstones a whole task, including source, before a late mint", async () => {
		expect((await revokeRepositoryCommand(f.b, input)).revoked).toBe(true);
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"Task source",
		);
		expect(f.mint).not.toHaveBeenCalled();
	});
	it("does not remint after an uncertain provider acknowledgement", async () => {
		f.mint.mockRejectedValue(new Error("network failure"));
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"outcome uncertain",
		);
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"already attempted",
		);
		expect(f.mint).toHaveBeenCalledTimes(1);
		const result = await revokeRepositoryCommand(f.b, input);
		expect(result).toMatchObject({
			revoked: false,
			pending: true,
			uncertain: true,
		});
		expect(result.safeAfter).toBeGreaterThan(Date.now() + 3800000);
	});
	it("revokes upstream and retains pending state when the provider is unavailable", async () => {
		const lease = await issueRepositoryLease(f.b, input);
		f.revoke.mockResolvedValue(false);
		expect(await revokeRepositoryLease(f.b.id, lease.grantId)).toMatchObject({
			revoked: false,
			pending: true,
		});
		expect(f.leases.find((l) => l.id === lease.grantId)?.token).toBe(
			"root-only-token",
		);
		f.revoke.mockResolvedValue(true);
		expect(await revokeRepositoryLease(f.b.id, lease.grantId)).toMatchObject({
			revoked: true,
			pending: false,
		});
		expect(f.leases.find((l) => l.id === lease.grantId)?.token).toBeNull();
	});
	it("blocks changed repository connection, original source, or owner", async () => {
		await issueRepositoryLease(f.b, input);
		await expect(
			issueRepositoryLease(f.b, { ...input, revision: "b".repeat(40) }),
		).rejects.toThrow("Task source");
		await expect(
			issueRepositoryLease(f.b, {
				...input,
				identity: { ...input.identity, subject: "other" },
			}),
		).rejects.toThrow();
		f.repo.fullName = "owner/replaced";
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"connection changed",
		);
		expect(f.mint).toHaveBeenCalledTimes(1);
	});
	it("cancels a credential whose issue races task revocation", async () => {
		f.mint.mockImplementation(async () => {
			await revokeRepositoryCommand(f.b, input);
			return {
				token: "root-only-token",
				credentialExpiresAt: Date.now() + 3600000,
			};
		});
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"interrupted",
		);
		expect(f.revoke).toHaveBeenCalledWith("root-only-token");
		expect(
			f.leases
				.filter((l) => l.operation !== "bind")
				.every((l) => l.token === null),
		).toBe(true);
	});
});

describe("typed brokered PR creation", () => {
	const command = {
		operation: "pr" as const,
		commandId: "00000000-0000-4000-8000-000000000009",
		expectedRevision: "c".repeat(40),
		expectedContentHash: "d".repeat(64),
		confirm: true as const,
		branch: "task/change",
		base: "main",
		title: "Fixture change",
		body: "Typed body",
	};
	const request: LeaseInput = { ...input, operation: "pr", command };
	const remote = (override?: {
		head?: string;
		failCreate?: boolean;
		diverged?: boolean;
	}) =>
		vi.fn(async (url: string, init?: RequestInit) => {
			if (url.endsWith("/pulls")) {
				if (override?.failCreate) {
					throw new Error("lost provider ACK");
				}
				return new Response(
					JSON.stringify({
						number: 1,
						html_url: "https://github.com/owner/private/pull/1",
						head: {
							sha: override?.head || command.expectedRevision,
							ref: command.branch,
							repo: { id: 99 },
						},
						base: { ref: "main" },
					}),
				);
			}
			if (url.includes("/compare/")) {
				return new Response(
					JSON.stringify({ status: override?.diverged ? "diverged" : "ahead" }),
				);
			}
			if (url.includes("/git/ref/heads/")) {
				return new Response(
					JSON.stringify({
						object: {
							sha: url.includes("main")
								? "b".repeat(40)
								: command.expectedRevision,
							type: "commit",
						},
					}),
				);
			}
			expect(init?.method).not.toBe("POST");
			return new Response(
				JSON.stringify({ id: 99, full_name: "owner/private" }),
			);
		});
	beforeEach(() => {
		f.leases.length = 0;
		f.events.length = 0;
		f.g.status = "active";
		f.b.enabled = true;
		f.b.version = 1;
		f.repo.fullName = "owner/private";
		f.mint.mockReset().mockResolvedValue({
			token: "root-only-token",
			credentialExpiresAt: Date.now() + 3600000,
		});
		f.revoke.mockReset().mockResolvedValue(true);
	});
	it("checks exact remote head/base/source lineage and stores a token-free result", async () => {
		const provider = remote();
		vi.stubGlobal("fetch", provider);
		const result = await createBrokerPullRequest(f.b, request);
		expect(result.pullRequest.url).toBe(
			"https://github.com/owner/private/pull/1",
		);
		expect(result.revocation.revoked).toBe(true);
		const record = f.leases.find((l) => l.operation === "pr")!;
		expect(record.publicationStatus).toBe("created");
		expect(record.token).toBeNull();
		const post = provider.mock.calls.find(([url]) => url.endsWith("/pulls"))!;
		expect(JSON.parse(String(post[1]?.body))).toEqual({
			title: command.title,
			body: command.body,
			head: command.branch,
			base: command.base,
		});
		vi.unstubAllGlobals();
	});
	it("records uncertain create outcome and never blindly posts the same command again", async () => {
		const provider = remote({ failCreate: true });
		vi.stubGlobal("fetch", provider);
		await expect(createBrokerPullRequest(f.b, request)).rejects.toThrow(
			"inspect",
		);
		expect(f.leases.find((l) => l.operation === "pr")?.publicationStatus).toBe(
			"uncertain",
		);
		await expect(createBrokerPullRequest(f.b, request)).rejects.toThrow(
			"already attempted",
		);
		expect(
			provider.mock.calls.filter(([url]) => url.endsWith("/pulls")),
		).toHaveLength(1);
		expect(f.revoke).toHaveBeenCalled();
		vi.unstubAllGlobals();
	});
	it("detects post-create branch movement without claiming atomic GitHub head CAS", async () => {
		vi.stubGlobal("fetch", remote({ head: "e".repeat(40) }));
		await expect(createBrokerPullRequest(f.b, request)).rejects.toThrow(
			"head or base changed",
		);
		const record = f.leases.find((l) => l.operation === "pr")!;
		expect(record.publicationStatus).toBe("head_changed");
		expect(record.publicationResult).toMatchObject({
			number: 1,
			headSha: "e".repeat(40),
		});
		expect(record.token).toBeNull();
		vi.unstubAllGlobals();
	});
	it("rejects non-descendant source before creating a PR", async () => {
		const provider = remote({ diverged: true });
		vi.stubGlobal("fetch", provider);
		await expect(createBrokerPullRequest(f.b, request)).rejects.toThrow(
			"descended",
		);
		expect(
			provider.mock.calls.filter(([url]) => url.endsWith("/pulls")),
		).toHaveLength(0);
		expect(f.revoke).toHaveBeenCalled();
		vi.unstubAllGlobals();
	});
});

describe("unobserved provider expiry is not proof of revocation", () => {
	it("keeps tokenless unknown issuance pending after the conservative estimate", async () => {
		f.leases.length = 0;
		f.b.version = 1;
		f.repo.fullName = "owner/private";
		f.g.status = "active";
		f.mint.mockReset().mockRejectedValue(new Error("lost mint ACK"));
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"outcome uncertain",
		);
		const row = f.leases.find((l) => l.operation === "read")!;
		const clock = vi
			.spyOn(Date, "now")
			.mockReturnValue(Number(row.credentialExpiresAt) + 3600000);
		try {
			expect(await revokeRepositoryLease(f.b.id, String(row.id))).toMatchObject(
				{ revoked: false, pending: true, uncertain: true },
			);
		} finally {
			clock.mockRestore();
		}
	});
});

describe("proven pre-dispatch failures", () => {
	it("does not manufacture unknown live credentials when no provider request happened", async () => {
		f.leases.length = 0;
		f.b.version = 1;
		f.repo.fullName = "owner/private";
		f.g.status = "active";
		f.mint.mockReset().mockRejectedValue(
			Object.assign(new Error("signing unavailable"), {
				name: "RepositoryCredentialNotIssued",
			}),
		);
		await expect(issueRepositoryLease(f.b, input)).rejects.toThrow(
			"no credential was issued",
		);
		expect(await revokeRepositoryCommand(f.b, input)).toMatchObject({
			revoked: true,
			pending: false,
			uncertain: false,
		});
	});
});
