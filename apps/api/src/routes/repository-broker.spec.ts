import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createRepositoryBrokerRoutes } from "./repository-broker.js";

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
			g: { permissions: ["read"], expiresAt: new Date(Date.now() + 3600000) },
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
});
