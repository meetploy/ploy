import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { createPrivateProfileRoutes } from "./private-profiles.js";
import { createRepositoryBrokerPublicGateway } from "./repository-broker.js";

import type { ServerTypes } from "@/vars.js";
import type { Context, Next } from "hono";

const mocks = vi.hoisted(() => ({ project: vi.fn(), role: vi.fn() }));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	db: { query: { project: { findFirst: mocks.project } } },
}));
vi.mock("@/middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.role,
}));
beforeEach(() => {
	vi.clearAllMocks();
	mocks.project.mockResolvedValue({ id: "project", organizationId: "org" });
	mocks.role.mockResolvedValue(undefined);
});
function fixture() {
	const publicRoutes = new OpenAPIHono<ServerTypes>();
	publicRoutes.get("/identity-fixture", (c) =>
		c.json({ nativeIdentityOnly: true }),
	);
	const root = createRepositoryBrokerPublicGateway(publicRoutes);
	const operatorGate = vi.fn(async (c: Context<ServerTypes>, next: Next) => {
		if (c.req.header("Authorization") !== "Bearer platform-operator-fixture") {
			return c.json(
				{ message: "Platform operator authentication required" },
				401,
			);
		}
		c.set("user", { id: "operator" } as never);
		await next();
		return undefined;
	});
	root.use("/*", operatorGate);
	const privateOperation = vi.fn(async () => ({
		available: false,
		reason: "HOSTED_PROOF_REQUIRED",
		protectionKind: "root-owned-file",
		sourceHash: "a".repeat(64),
	}));
	root.route("/projects", createPrivateProfileRoutes(privateOperation));
	return { root, operatorGate, privateOperation };
}
function integrationTests() {
	test("repository public identity namespace remains outside operator membership without dropping private auth", async () => {
		const f = fixture();
		const response = await f.root.request(
			"http://local/repository-broker/identity-fixture",
			{ headers: { Authorization: "Bearer native-identity-fixture" } },
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ nativeIdentityOnly: true });
		expect(f.operatorGate).not.toHaveBeenCalled();
		expect(f.privateOperation).not.toHaveBeenCalled();
	});
	test.each([
		"native-identity-fixture",
		"broker-service-fixture",
		"broker-task-fixture",
	])(
		"%s cannot reach private custody through the public gateway",
		async (token) => {
			const f = fixture();
			const response = await f.root.request(
				"http://local/projects/project/private-profile-capabilities?organizationId=org",
				{ headers: { Authorization: "Bearer " + token } },
			);
			expect(response.status).toBe(401);
			expect(f.operatorGate).toHaveBeenCalledOnce();
			expect(f.privateOperation).not.toHaveBeenCalled();
			expect(mocks.role).not.toHaveBeenCalled();
		},
	);
	test("private custody still requires platform operator plus exact organization manager authorization", async () => {
		const f = fixture();
		const response = await f.root.request(
			"http://local/projects/project/private-profile-capabilities?organizationId=org",
			{ headers: { Authorization: "Bearer platform-operator-fixture" } },
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			available: false,
			reason: "HOSTED_PROOF_REQUIRED",
		});
		expect(mocks.role).toHaveBeenCalledWith("operator", "org");
		expect(f.privateOperation).toHaveBeenCalledWith(
			"capabilities",
			{ projectId: "project", organizationId: "org", resourceId: undefined },
			{ organizationId: "org" },
		);
	});
}
describe(
	"integrated broker public namespace and protected custody auth boundary",
	integrationTests,
);
