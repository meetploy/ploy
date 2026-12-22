import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi, afterEach } from "vitest";

import { assertOrganizationManager } from "@/middleware/organization-role.js";

import {
	createRepositoryBrokerRoutes,
	createRepositoryBrokerPublicGateway,
} from "./repository-broker.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

const f = vi.hoisted(() => ({
	b: {
		id: "broker",
		organizationId: "org",
		projectId: "project",
		nativeClientId: "org_org_app",
		nativeClientRevision: 1,
		issuer: "http://localhost:4002",
		version: 1,
		enabled: true,
		publishEnabled: true,
	},
	start: vi.fn(),
	list: vi.fn(),
	approve: vi.fn(),
	pending: vi.fn(),
	authenticate: vi.fn(),
	eligible: vi.fn(),
}));
vi.mock("../services/repository-broker.js", () => ({
	findBroker: async () => f.b,
	brokerIssuer: () => "http://localhost:4002",
	brokerMetadata: (b: unknown) => b,
	startRepositoryConsent: f.start,
	listRepositoryGrants: f.list,
	approveRepositoryConsent: f.approve,
	pendingConsent: f.pending,
	authenticateBroker: f.authenticate,
	eligibleRepositories: f.eligible,
	authorizeRepository: vi.fn(),
	configureBroker: vi.fn(),
	createBrokerPullRequest: vi.fn(),
	issueRepositoryLease: vi.fn(),
	revokeRepositoryGrant: vi.fn(),
	revokeRepositoryLease: vi.fn(),
	revokeRepositoryCommand: vi.fn(),
}));
const refs = vi.hoisted(() => vi.fn());
vi.mock("../services/repository-broker-refs.js", () => ({
	listRepositoryRefs: refs,
}));
vi.mock("@meetploy/db", () => ({ db: {} }));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: vi.fn(),
}));

const principal = {
	sub: "canonical-owner",
	aud: "org_org_app",
	client_id: "org_org_app",
};
function fixture() {
	const auth = {
		nativeUserinfo: vi.fn(async () => principal),
		browserUser: vi.fn(async () => ({ id: "canonical-owner" })),
		registration: vi.fn(async () => ({
			organizationId: "org",
			revision: 1,
			deletedAt: null,
		})),
	};
	return { auth, ...createRepositoryBrokerRoutes(auth) };
}
const json = (body: unknown, token = "native-token") => ({
	method: "POST",
	headers: {
		"Content-Type": "application/json",
		Authorization: `Bearer ${token}`,
	},
	body: JSON.stringify(body),
});
describe("repository broker HTTP authority", () => {
	beforeEach(() => {
		vi.stubEnv("REPOSITORY_BROKER_ENABLED", "true");
		f.start.mockReset().mockResolvedValue({
			consentId: "consent",
			consentUrl:
				"http://localhost:4002/repository-broker/consent/consent?ticket=opaque",
			expiresAt: Date.now() + 300000,
		});
		f.list.mockReset().mockResolvedValue([]);
		f.authenticate.mockReset().mockImplementation(async (_id, token) => {
			if (token !== "service-secret") {
				throw new HTTPException(403);
			}
			return f.b;
		});
		f.pending.mockReset().mockResolvedValue({
			b: f.b,
			g: {
				permissions: ["read"],
				consentExpiresAt: new Date(Date.now() + 1800000),
				expiresAt: new Date(Date.now() + 3600000),
			},
		});
		f.eligible.mockReset().mockResolvedValue([
			{
				id: "repo",
				fullName: "owner/<script>alert(1)</script>",
				private: true,
			},
		]);
		f.approve.mockReset().mockResolvedValue({});
	});
	it("uses canonical native sub and server-selected app audience, never caller owner/email", async () => {
		const { publicRoutes, auth } = fixture();
		const response = await publicRoutes.request(
			"/broker/consents",
			json({ tenantId: "tenant", permissions: ["read"], ttlSeconds: 3600 }),
		);
		expect(response.status).toBe(200);
		expect(auth.nativeUserinfo).toHaveBeenCalledWith(
			"native-token",
			"org_org_app",
		);
		expect(f.start).toHaveBeenCalledWith(
			f.b,
			"canonical-owner",
			expect.anything(),
		);
		expect(
			(
				await publicRoutes.request(
					"/broker/consents",
					json({
						tenantId: "tenant",
						permissions: ["read"],
						ttlSeconds: 3600,
						ownerUserId: "maintainer",
					}),
				)
			).status,
		).toBe(400);
	});
	it("rejects other audiences and registration revisions", async () => {
		const { publicRoutes, auth } = fixture();
		auth.nativeUserinfo.mockResolvedValue({ ...principal, aud: "other" });
		expect(
			(
				await publicRoutes.request("/broker/repositories?tenantId=tenant", {
					headers: { Authorization: "Bearer native-token" },
				})
			).status,
		).toBe(401);
		auth.registration.mockResolvedValue({
			organizationId: "org",
			revision: 2,
			deletedAt: null,
		});
		expect(
			(
				await publicRoutes.request("/broker/repositories?tenantId=tenant", {
					headers: { Authorization: "Bearer native-token" },
				})
			).status,
		).toBe(403);
		expect(f.list).not.toHaveBeenCalled();
	});
	it("never treats native identity tokens or platform cookies as service credentials", async () => {
		const { publicRoutes } = fixture();
		const body = {
			tenantId: "tenant",
			identity: { issuer: f.b.issuer, subject: "canonical-owner" },
		};
		expect(
			(await publicRoutes.request("/broker/grants/list", json(body))).status,
		).toBe(403);
		expect(
			(
				await publicRoutes.request(
					"/broker/grants/list",
					json(body, "service-secret"),
				)
			).status,
		).toBe(200);
		expect(
			(
				await publicRoutes.request("/broker/grants/list", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Cookie: "session=platform",
					},
					body: JSON.stringify(body),
				})
			).status,
		).toBe(401);
	});
	it("serves ref lookups to the service credential only, with a strict bounded body", async () => {
		const { publicRoutes } = fixture();
		refs.mockReset().mockResolvedValue({
			repositoryId: "github_99",
			kind: "branches",
			page: 1,
			nextPage: null,
			defaultBranch: "main",
			refs: [{ name: "main", sha: "a".repeat(40) }],
		});
		const body = {
			tenantId: "tenant",
			repositoryId: "github_99",
			authorizationId: "grant",
			version: 1,
			identity: { issuer: "http://localhost:4002", subject: "canonical-owner" },
			kind: "branches",
		};
		expect(
			(await publicRoutes.request("/broker/grants/refs", json(body))).status,
			"a native login is not a service credential",
		).toBe(403);
		const ok = await publicRoutes.request(
			"/broker/grants/refs",
			json(body, "service-secret"),
		);
		expect(ok.status).toBe(200);
		expect(ok.headers.get("cache-control")).toBe("no-store");
		expect(refs).toHaveBeenCalledWith(f.b, { ...body, page: 1 });
		for (const bad of [
			{ ...body, page: 11 },
			{ ...body, kind: "tags" },
			{ ...body, perPage: 1000 },
			{ ...body, repositoryId: "owner/private" },
		]) {
			expect(
				(
					await publicRoutes.request(
						"/broker/grants/refs",
						json(bad, "service-secret"),
					)
				).status,
			).toBe(400);
		}
		expect(refs).toHaveBeenCalledTimes(1);
	});
	it("fails closed until the explicit instance flag is enabled", async () => {
		vi.stubEnv("REPOSITORY_BROKER_ENABLED", "false");
		const { publicRoutes } = fixture();
		const r = await publicRoutes.request(
			"/broker/consents",
			json({ tenantId: "tenant", permissions: ["read"], ttlSeconds: 3600 }),
		);
		expect(r.status).toBe(503);
		expect(f.start).not.toHaveBeenCalled();
		expect(r.headers.get("cache-control")).toBe("no-store");
	});
	it("does not confer service organization roles through public native login", async () => {
		const { managementRoutes } = fixture();
		const r = await managementRoutes.request(
			"/org/projects/project/repository-broker",
			{
				...json({
					nativeClientId: "org_org_app",
					serviceSecret: "s".repeat(43),
					enabled: true,
					publishEnabled: false,
					confirmation: "CONFIGURE",
				}),
				method: "PUT",
			},
		);
		expect(r.status).toBe(401);
	});
	it("requires same-origin explicit selected-repository browser approval", async () => {
		const { publicRoutes } = fixture();
		const data = new URLSearchParams({
			ticket: "t".repeat(43),
			repositoryId: "repo",
			confirmation: "ALLOW",
		});
		const bad = await publicRoutes.request("/consent/consent", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Origin: "https://evil.test",
			},
			body: data,
		});
		expect(bad.status).toBe(403);
		expect(f.approve).not.toHaveBeenCalled();
		const good = await publicRoutes.request("/consent/consent", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Origin: f.b.issuer,
			},
			body: data,
		});
		expect(good.status).toBe(200);
		expect(f.approve).toHaveBeenCalledWith(
			"consent",
			"t".repeat(43),
			"canonical-owner",
			"repo",
		);
	});
	it("rejects consent links and forms without a valid ticket as bad requests", async () => {
		const { publicRoutes } = fixture();
		for (const path of ["/consent/consent", "/consent/consent?ticket=short"]) {
			const page = await publicRoutes.request(path);
			expect(page.status).toBe(400);
			expect(await page.text()).toContain("invalid ticket");
		}
		const form = await publicRoutes.request("/consent/consent", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Origin: f.b.issuer,
			},
			body: new URLSearchParams({
				repositoryId: "repo",
				confirmation: "ALLOW",
			}),
		});
		expect(form.status).toBe(400);
		expect(f.pending).not.toHaveBeenCalled();
		expect(f.approve).not.toHaveBeenCalled();
	});
	it("escapes repository labels and pins browser content security policy", async () => {
		const { publicRoutes } = fixture();
		const r = await publicRoutes.request(
			`/consent/consent?ticket=${"t".repeat(43)}`,
		);
		const text = await r.text();
		expect(text).not.toContain("<script>");
		expect(text).toContain("&lt;script&gt;");
		expect(r.headers.get("content-security-policy")).toContain(
			"frame-ancestors 'none'",
		);
		expect(r.headers.get("referrer-policy")).toBe("no-referrer");
	});
	it("explains an empty repository list with GitHub App install and reload links instead of a dead form", async () => {
		vi.stubEnv("GITHUB_APP_NAME", "meet-ploy");
		f.eligible.mockResolvedValue([]);
		const { publicRoutes } = fixture();
		const ticket = "t".repeat(43);
		const r = await publicRoutes.request(`/consent/consent?ticket=${ticket}`);
		const text = await r.text();
		expect(r.status).toBe(200);
		expect(text).not.toContain("<form");
		expect(text).toContain("No repository available yet");
		expect(text).toContain(
			'href="https://github.com/apps/meet-ploy/installations/new"',
		);
		expect(text).toContain(`href="?ticket=${ticket}"`);
		expect(text).toContain("stays valid until");
		expect(f.approve).not.toHaveBeenCalled();
		vi.unstubAllEnvs();
	});
	it("offers the install link next to a non-empty list for repositories that are not listed", async () => {
		vi.stubEnv("GITHUB_APP_NAME", "meet-ploy");
		const { publicRoutes } = fixture();
		const ticket = "t".repeat(43);
		const text = await (
			await publicRoutes.request(`/consent/consent?ticket=${ticket}`)
		).text();
		expect(text).toContain('<form method="post">');
		expect(text).toContain("Repository not listed?");
		expect(text).toContain(
			'href="https://github.com/apps/meet-ploy/installations/new"',
		);
		expect(text).toContain(`href="?ticket=${ticket}"`);
		vi.unstubAllEnvs();
	});
	it.each([
		{ state: "no repository qualifies", empty: true },
		{ state: "a repository is not listed", empty: false },
	])(
		"says before the install link that the app asks for more than the service gets when $state",
		async ({ empty }) => {
			if (empty) {
				f.eligible.mockResolvedValue([]);
			}
			const { publicRoutes } = fixture();
			const r = await publicRoutes.request(
				`/consent/consent?ticket=${"t".repeat(43)}`,
			);
			const text = (await r.text()).replace(/\s+/g, " ");
			const start = text.indexOf(
				empty ? "No repository available yet" : "Repository not listed?",
			);
			const notice = text.indexOf(
				'The app itself asks for more permissions on GitHub than this service gets. This service only gets the access listed above, and on GitHub you can choose "Only select repositories".',
			);
			const access = text.indexOf("Permissions: read.");
			expect(access).toBeGreaterThan(-1);
			expect(start).toBeGreaterThan(access);
			expect(notice).toBeGreaterThan(start);
			expect(text.indexOf("/installations/new")).toBeGreaterThan(notice);
			expect(r.headers.get("content-security-policy")).toBe(
				"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
			);
		},
	);
	it("shows when the link stops working: the earlier of the ticket and grant expiry", async () => {
		const { publicRoutes } = fixture();
		const early = new Date(Date.now() + 600000);
		const late = new Date(Date.now() + 1800000);
		for (const expiry of [
			{ consentExpiresAt: late, expiresAt: early },
			{ consentExpiresAt: early, expiresAt: late },
		]) {
			f.pending.mockResolvedValue({
				b: f.b,
				g: { permissions: ["read"], ...expiry },
			});
			const text = await (
				await publicRoutes.request(`/consent/consent?ticket=${"t".repeat(43)}`)
			).text();
			expect(text).toContain(`stays valid until ${early.toISOString()}`);
			expect(text).not.toContain(`stays valid until ${late.toISOString()}`);
		}
	});
	it("lets callers opt into a consent ticket that survives a GitHub App install round trip", async () => {
		const { publicRoutes } = fixture();
		const body = {
			tenantId: "tenant",
			permissions: ["read"],
			ttlSeconds: 3600,
		};
		expect(
			(
				await publicRoutes.request(
					"/broker/consents",
					json({ ...body, consentTtlSeconds: 1800 }),
				)
			).status,
		).toBe(200);
		expect(f.start).toHaveBeenLastCalledWith(f.b, "canonical-owner", {
			...body,
			consentTtlSeconds: 1800,
		});
		f.start.mockClear();
		for (const consentTtlSeconds of [1801, 59, 600.5]) {
			expect(
				(
					await publicRoutes.request(
						"/broker/consents",
						json({ ...body, consentTtlSeconds }),
					)
				).status,
			).toBe(400);
		}
		expect(f.start).not.toHaveBeenCalled();
	});
});
function nonmemberGateway() {
	const { publicRoutes, managementRoutes, auth } = fixture();
	const gateway = createRepositoryBrokerPublicGateway(publicRoutes);
	const maintainerMembership = vi.fn(async (c: Context<ServerTypes>) =>
		c.json({ message: "Operator organization membership required" }, 403),
	);
	gateway.use("/*", maintainerMembership);
	gateway.route("/orgs", managementRoutes);
	return { gateway, maintainerMembership, auth };
}

describe("public repository consent outside operator organization middleware", () => {
	beforeEach(() => {
		vi.stubEnv("REPOSITORY_BROKER_ENABLED", "true");
		vi.mocked(assertOrganizationManager).mockRejectedValue(
			new HTTPException(403, {
				message: "Not an operator organization member",
			}),
		);
		f.start.mockReset().mockResolvedValue({
			consentId: "consent",
			consentUrl: "http://localhost:4002/repository-broker/consent/consent",
			expiresAt: Date.now() + 300000,
		});
		f.pending.mockReset().mockResolvedValue({
			b: f.b,
			g: {
				permissions: ["read", "publish"],
				tenantId: "customer-tenant",
				consentExpiresAt: new Date(Date.now() + 300000),
				expiresAt: new Date(Date.now() + 3600000),
			},
		});
		f.eligible
			.mockReset()
			.mockResolvedValue([
				{ id: "owned-repo", fullName: "customer-org/private", private: true },
			]);
		f.approve.mockReset().mockResolvedValue({});
	});
	afterEach(() => {
		vi.mocked(assertOrganizationManager).mockReset();
		vi.unstubAllEnvs();
	});
	it("lets a verified nonmember request and approve their selected private repository", async () => {
		const { gateway, maintainerMembership, auth } = nonmemberGateway();
		const requested = await gateway.request(
			"/repository-broker/broker/consents",
			json({
				tenantId: "customer-tenant",
				permissions: ["read", "publish"],
				ttlSeconds: 3600,
			}),
		);
		expect(requested.status).toBe(200);
		const page = await gateway.request(
			`/repository-broker/consent/consent?ticket=${"t".repeat(43)}`,
			{ headers: { Cookie: "session=customer-browser" } },
		);
		expect(page.status).toBe(200);
		expect(await page.text()).toContain("customer-org/private");
		const approved = await gateway.request(
			"/repository-broker/consent/consent",
			{
				method: "POST",
				headers: {
					Origin: f.b.issuer,
					Cookie: "session=customer-browser",
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					ticket: "t".repeat(43),
					repositoryId: "owned-repo",
					confirmation: "ALLOW",
				}),
			},
		);
		expect(approved.status).toBe(200);
		expect(auth.nativeUserinfo).toHaveBeenCalledWith(
			"native-token",
			f.b.nativeClientId,
		);
		expect(f.approve).toHaveBeenCalledWith(
			"consent",
			"t".repeat(43),
			principal.sub,
			"owned-repo",
		);
		expect(maintainerMembership).not.toHaveBeenCalled();
		expect(assertOrganizationManager).not.toHaveBeenCalled();
	});
	it("keeps project service-credential management behind operator authorization", async () => {
		const { gateway, maintainerMembership } = nonmemberGateway();
		const response = await gateway.request(
			"/orgs/org/projects/project/repository-broker",
			{ headers: { Cookie: "session=customer-browser" } },
		);
		expect(response.status).toBe(403);
		expect(maintainerMembership).toHaveBeenCalledTimes(1);
	});
});
