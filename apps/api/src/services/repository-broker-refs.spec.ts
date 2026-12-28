import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { refsInput } from "./repository-broker-policy.js";
import {
	listRepositoryRefs,
	REFS_RATE_LIMIT_PER_MINUTE,
	refsRevokeFailureCount,
	repositoryRefsRateLimit,
} from "./repository-broker-refs.js";

const f = vi.hoisted(() => ({
	authorize: vi.fn(),
	selected: vi.fn(),
	gitHubAccess: vi.fn(),
	mint: vi.fn(),
	revoke: vi.fn(),
	logError: vi.fn(),
	counters: new Map<string, number>(),
	redisDown: false,
}));
vi.mock("@meetploy/logger", () => ({
	logger: { error: f.logError, warn: vi.fn(), info: vi.fn() },
}));
vi.mock("./repository-broker.js", () => ({
	assertGitHubAccess: f.gitHubAccess,
	authorizeRepository: f.authorize,
	selectedRepository: f.selected,
}));
vi.mock("@meetploy/source", () => ({
	issueSelectedRepositoryCredential: f.mint,
	revokeSelectedRepositoryCredential: f.revoke,
}));
vi.mock("@meetploy/cache", () => ({
	redisClient: {
		eval: vi.fn(async (_script: string, _n: number, key: string) => {
			if (f.redisDown) {
				throw new Error("redis unavailable");
			}
			const next = (f.counters.get(key) ?? 0) + 1;
			f.counters.set(key, next);
			return next;
		}),
	},
}));

const broker = {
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
const grant = {
	id: "grant",
	ownerUserId: "owner",
	permissions: ["read"],
};
const repo = { id: "repo", githubId: 99, fullName: "owner/private" };
const installation = { githubInstallationId: 42 };
const input = refsInput.parse({
	tenantId: "tenant",
	repositoryId: "github_99",
	authorizationId: "grant",
	version: 1,
	identity: { issuer: "http://localhost:4002", subject: "owner" },
	kind: "branches",
});
const sha = (c: string) => c.repeat(40);
const json = (body: unknown, link?: string) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: link ? { link } : {},
	});
function github(pages: Record<string, () => Response>) {
	const calls: string[] = [];
	const fetch = vi.fn(async (url: string, init?: RequestInit) => {
		calls.push(url);
		expect((init?.headers as Record<string, string>).Authorization).toBe(
			"Bearer ghs_refs_token",
		);
		const path = url.replace("https://api.github.com/repos/owner/private", "");
		const handler =
			pages[path.split("?")[0] === "" ? "" : path.split("?")[0]] ??
			(() => new Response("{}", { status: 404 }));
		return handler();
	});
	return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}
const meta = () =>
	json({ id: 99, full_name: "owner/private", default_branch: "main" });

describe("repository ref lookup", () => {
	beforeEach(() => {
		f.counters.clear();
		f.redisDown = false;
		f.authorize.mockReset().mockResolvedValue({ g: grant });
		f.selected.mockReset().mockResolvedValue({ repo, installation });
		f.gitHubAccess.mockReset().mockResolvedValue(undefined);
		f.mint
			.mockReset()
			.mockResolvedValue({ token: "ghs_refs_token", credentialExpiresAt: 0 });
		f.revoke.mockReset().mockResolvedValue(true);
	});

	it("returns branch names and SHAs only, revokes the read credential and never returns it", async () => {
		const gh = github({
			"": meta,
			"/branches": () =>
				json(
					[
						{ name: "main", commit: { sha: sha("a") } },
						{ name: "feature/x", commit: { sha: sha("b") } },
						{ name: "../evil", commit: { sha: sha("c") } },
						{ name: "no-sha", commit: { sha: "nope" } },
					],
					'<https://api.github.com/x?page=2>; rel="next"',
				),
		});
		const result = await listRepositoryRefs(broker, input, {
			rateLimit: async () => {},
			fetch: gh.fetch,
		});
		expect(result).toEqual({
			repositoryId: "github_99",
			kind: "branches",
			page: 1,
			nextPage: 2,
			defaultBranch: "main",
			refs: [
				{ name: "main", sha: sha("a") },
				{ name: "feature/x", sha: sha("b") },
			],
		});
		expect(f.mint).toHaveBeenCalledWith(42, 99, "refs");
		expect(f.revoke).toHaveBeenCalledWith("ghs_refs_token");
		expect(JSON.stringify(result)).not.toContain("ghs_");
		expect(gh.calls[1]).toContain("/branches?per_page=100&page=1");
	});

	it("asks GitHub for the owner's access before a credential is issued", async () => {
		f.gitHubAccess.mockRejectedValue(new HTTPException(503));
		await expect(
			listRepositoryRefs(broker, input, { rateLimit: async () => {} }),
		).rejects.toMatchObject({ status: 503 });
		expect(f.gitHubAccess).toHaveBeenCalledWith("owner", 99, false);
		expect(f.mint).not.toHaveBeenCalled();
	});

	it("lists open pull requests with head commits and plain titles", async () => {
		const gh = github({
			"": meta,
			"/pulls": () =>
				json([
					{
						number: 7,
						title: "Fix\u0000 login\nflow",
						draft: true,
						head: { ref: "fix", sha: sha("d"), repo: { id: 99 } },
						base: { ref: "main" },
					},
					{
						number: 8,
						title: "From a fork",
						head: { ref: "patch", sha: sha("e"), repo: { id: 5 } },
						base: { ref: "main" },
					},
					{ number: -1, title: "bad", head: {}, base: {} },
				]),
		});
		const result = await listRepositoryRefs(
			broker,
			{ ...input, kind: "pulls" },
			{ rateLimit: async () => {}, fetch: gh.fetch },
		);
		expect(result.nextPage).toBeNull();
		expect(result.pulls).toEqual([
			{
				number: 7,
				title: "Fix  login flow",
				headRef: "fix",
				headSha: sha("d"),
				baseRef: "main",
				draft: true,
				crossRepository: false,
			},
			{
				number: 8,
				title: "From a fork",
				headRef: "patch",
				headSha: sha("e"),
				baseRef: "main",
				draft: false,
				crossRepository: true,
			},
		]);
		expect(gh.calls[1]).toContain("/pulls?state=open");
	});

	it("an unknown, unconnected or foreign repository fails like a missing one, without minting", async () => {
		const denied = new HTTPException(403, {
			message: "Repository authorization denied",
		});
		f.authorize.mockRejectedValue(denied);
		for (const probe of [
			{ ...input, repositoryId: "github_12345" },
			{ ...input, authorizationId: "someone-elses-grant" },
			{ ...input, identity: { ...input.identity, subject: "not-the-owner" } },
		]) {
			await expect(
				listRepositoryRefs(broker, probe, { rateLimit: async () => {} }),
			).rejects.toBe(denied);
		}
		expect(f.mint).not.toHaveBeenCalled();
	});

	it("checks that one commit exists, answers null for a SHA that isn't a commit there, and revokes", async () => {
		const commitInput = refsInput.parse({
			...input,
			kind: "commit",
			sha: sha("c"),
			page: undefined,
		});
		for (const [reply, expected] of [
			[() => json({ sha: sha("c") }), { sha: sha("c") }],
			[() => json({ sha: sha("d") }), null],
			[() => new Response("{}", { status: 422 }), null],
			[() => new Response("{}", { status: 404 }), null],
		] as const) {
			f.revoke.mockClear();
			const gh = github({ "": meta, [`/commits/${sha("c")}`]: reply });
			const result = await listRepositoryRefs(broker, commitInput, {
				rateLimit: async () => {},
				fetch: gh.fetch,
			});
			expect(result).toEqual({
				repositoryId: "github_99",
				kind: "commit",
				page: 1,
				nextPage: null,
				defaultBranch: "main",
				commit: expected,
			});
			expect(f.revoke).toHaveBeenCalledWith("ghs_refs_token");
		}
		const gh = github({
			"": meta,
			[`/commits/${sha("c")}`]: () => new Response("{}", { status: 500 }),
		});
		await expect(
			listRepositoryRefs(broker, commitInput, {
				rateLimit: async () => {},
				fetch: gh.fetch,
			}),
		).rejects.toMatchObject({ status: 502 });
		for (const bad of [
			{ ...input, kind: "commit" },
			{ ...input, kind: "commit", sha: "abc" },
			{ ...input, kind: "commit", sha: sha("c"), page: 2 },
			{ ...input, kind: "branches", sha: sha("c") },
		]) {
			expect(refsInput.safeParse(bad).success).toBe(false);
		}
	});

	it("revokes the credential when GitHub throws or times out mid-lookup", async () => {
		for (const failure of [
			new TypeError("fetch failed"),
			new DOMException(
				"The operation was aborted due to timeout",
				"TimeoutError",
			),
		]) {
			f.revoke.mockClear();
			let calls = 0;
			const fetch = vi.fn(async () => {
				calls++;
				if (calls === 1) {
					return meta();
				}
				throw failure;
			}) as unknown as typeof globalThis.fetch;
			await expect(
				listRepositoryRefs(broker, input, { rateLimit: async () => {}, fetch }),
			).rejects.toMatchObject({ status: 502 });
			expect(f.revoke).toHaveBeenCalledWith("ghs_refs_token");
		}
	});

	it("counts and logs a credential GitHub did not revoke, never the token", async () => {
		f.logError.mockClear();
		const before = refsRevokeFailureCount();
		for (const revoke of [
			() => f.revoke.mockResolvedValue(false),
			() => f.revoke.mockRejectedValue(new Error("network down")),
		]) {
			revoke();
			const gh = github({ "": meta, "/branches": () => json([]) });
			await listRepositoryRefs(broker, input, {
				rateLimit: async () => {},
				fetch: gh.fetch,
			});
		}
		expect(refsRevokeFailureCount()).toBe(before + 2);
		expect(f.logError).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(f.logError.mock.calls)).not.toContain("ghs_");
		expect(f.logError.mock.calls[0][1]).toMatchObject({
			brokerId: "broker",
			repositoryId: "github_99",
		});
	});

	it("requires read permission on the grant", async () => {
		f.authorize.mockResolvedValue({ g: { ...grant, permissions: [] } });
		await expect(
			listRepositoryRefs(broker, input, { rateLimit: async () => {} }),
		).rejects.toMatchObject({ status: 403 });
		expect(f.mint).not.toHaveBeenCalled();
	});

	it("refuses a repository whose identity changed and still revokes the credential", async () => {
		const gh = github({
			"": () => json({ id: 100, full_name: "owner/private" }),
		});
		await expect(
			listRepositoryRefs(broker, input, {
				rateLimit: async () => {},
				fetch: gh.fetch,
			}),
		).rejects.toMatchObject({ status: 403 });
		expect(f.revoke).toHaveBeenCalledWith("ghs_refs_token");
	});

	it("pages are bounded: at most 10, fixed page size, no next page after the last", async () => {
		expect(refsInput.safeParse({ ...input, page: 11 }).success).toBe(false);
		expect(refsInput.safeParse({ ...input, page: 0 }).success).toBe(false);
		expect(refsInput.safeParse({ ...input, perPage: 1000 }).success).toBe(
			false,
		);
		const many = Array.from({ length: 150 }, (_, i) => ({
			name: `b${i}`,
			commit: { sha: sha("f") },
		}));
		const gh = github({
			"": meta,
			"/branches": () => json(many, '<x>; rel="next"'),
		});
		const result = await listRepositoryRefs(
			broker,
			{ ...input, page: 10 },
			{ rateLimit: async () => {}, fetch: gh.fetch },
		);
		expect(result.refs).toHaveLength(100);
		expect(result.nextPage).toBeNull();
		expect(gh.calls[1]).toContain("page=10");
	});

	it("rate-limits per account, counts probes too, and fails closed without Redis", async () => {
		const gh = github({ "": meta, "/branches": () => json([]) });
		for (let i = 0; i < REFS_RATE_LIMIT_PER_MINUTE; i++) {
			await listRepositoryRefs(broker, input, { fetch: gh.fetch });
		}
		await expect(
			listRepositoryRefs(broker, input, { fetch: gh.fetch }),
		).rejects.toMatchObject({ status: 429 });
		f.authorize.mockRejectedValue(new HTTPException(403));
		await expect(
			listRepositoryRefs(
				broker,
				{ ...input, repositoryId: "github_1" },
				{ fetch: gh.fetch },
			),
		).rejects.toMatchObject({ status: 429 });
		await expect(
			listRepositoryRefs(
				broker,
				{ ...input, identity: { ...input.identity, subject: "other" } },
				{ fetch: gh.fetch },
			),
		).rejects.toMatchObject({ status: 403 });
		f.redisDown = true;
		await expect(repositoryRefsRateLimit("broker:owner")).rejects.toMatchObject(
			{ status: 503 },
		);
	});
});
