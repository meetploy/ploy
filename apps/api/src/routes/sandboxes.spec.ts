import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerTypes } from "@/vars.js";

const {
	findMemberships,
	findMembership,
	findProject,
	postToSandbox,
	findSandboxes,
} = vi.hoisted(() => ({
	findMemberships: vi.fn(),
	findMembership: vi.fn(),
	findProject: vi.fn(),
	findSandboxes: vi.fn(),
	postToSandbox: vi.fn(),
}));

vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			project: { findFirst: findProject },
			sandbox: { findMany: findSandboxes },
			userOrganization: {
				findMany: findMemberships,
				findFirst: findMembership,
			},
			projectSandboxBinding: { findFirst: vi.fn().mockResolvedValue(null) },
		},
	},
	OrganizationRole: { VIEWER: "viewer" },
	OrganizationStatus: { DELETED: "deleted" },
	ProjectStatus: { DELETED: "deleted" },
	SandboxStatus: {
		PROVISIONING: "provisioning",
		RUNNING: "running",
		SLEEPING: "sleeping",
		STOPPED: "stopped",
		DESTROYED: "destroyed",
	},
}));

vi.mock("@/lib/sandbox-service-client.js", () => ({
	fetchActiveSandboxIds: vi.fn().mockResolvedValue(new Set()),
	getSandboxAuthToken: () => "static-token",
	postToSandboxService: postToSandbox,
}));

const { default: sandboxRoutes } = await import("./sandboxes.js");

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: "user-1" } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", sandboxRoutes);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: "error" }, 500),
);

function asRole(role: string) {
	findMemberships.mockResolvedValue([{ organizationId: "org-1", role }]);
	findMembership.mockResolvedValue({
		role,
		organization: { id: "org-1", status: "active" },
	});
}

function post(path: string, body?: unknown) {
	return app.request(`/projects/proj-1/sandboxes/box/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

describe("sandbox management routes", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		findProject.mockResolvedValue({
			id: "proj-1",
			organizationId: "org-1",
			status: "active",
		});
		postToSandbox.mockImplementation(() =>
			Promise.resolve(new Response(JSON.stringify({ ok: true }))),
		);
	});

	it("refuses destroy for members", async () => {
		asRole("developer");
		const res = await post("destroy", { confirm: "DELETE" });
		expect(res.status).toBe(403);
		expect(postToSandbox).not.toHaveBeenCalled();
	});

	it("requires a DELETE confirmation from managers", async () => {
		asRole("owner");
		expect((await post("destroy")).status).toBe(400);
		expect((await post("destroy", { confirm: "yes" })).status).toBe(400);
		expect(postToSandbox).not.toHaveBeenCalled();

		const res = await post("destroy", { confirm: "DELETE" });
		expect(res.status).toBe(200);
		expect(postToSandbox).toHaveBeenCalledWith(
			"box",
			"destroy",
			expect.anything(),
			"static-token",
		);
	});

	it("lets members do plain launches but not choose image or keepAlive", async () => {
		asRole("developer");
		expect((await post("launch", {})).status).toBe(200);
		expect((await post("launch", { image: "x" })).status).toBe(403);
		expect((await post("launch", { keepAlive: true })).status).toBe(403);
		expect((await post("resume")).status).toBe(200);
		expect((await post("stop")).status).toBe(200);
	});

	it("refuses launch, resume and stop for viewers", async () => {
		asRole("viewer");
		expect((await post("launch", {})).status).toBe(403);
		expect((await post("resume")).status).toBe(403);
		expect((await post("stop")).status).toBe(403);
		expect(postToSandbox).not.toHaveBeenCalled();
	});

	it.each([
		[400, "launch.ttlSeconds must be a positive integer"],
		[409, "Sandbox project policy is disabled"],
	])("passes on a %i refusal with its reason", async (status, error) => {
		asRole("developer");
		postToSandbox.mockResolvedValue(Response.json({ error }, { status }));
		const res = await post("launch", {});
		expect(res.status).toBe(status);
		expect(await res.json()).toEqual({ message: error });
	});

	it.each([401, 500, 503])(
		"reports a %i of the sandbox service as a 502",
		async (status) => {
			asRole("developer");
			postToSandbox.mockResolvedValue(
				Response.json({ error: "Sandbox launch failed" }, { status }),
			);
			expect((await post("launch", {})).status).toBe(502);
		},
	);

	it("restricts secrets to managers", async () => {
		asRole("developer");
		expect((await post("secrets", { vars: { A: "1" } })).status).toBe(403);
		asRole("admin");
		expect((await post("secrets", { vars: { A: "1" } })).status).toBe(200);
	});
	it.each(["launch", "resume", "stop", "destroy", "secrets"])(
		"refuses %s of internal build sandboxes even for owners",
		async (action) => {
			asRole("owner");
			const res = await app.request(
				`/projects/proj-1/sandboxes/${encodeURIComponent("ploy-build:proj-1:hash")}/${action}`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(
						action === "destroy"
							? { confirm: "DELETE" }
							: action === "secrets"
								? { vars: {} }
								: {},
					),
				},
			);
			expect(res.status).toBe(404);
			expect(postToSandbox).not.toHaveBeenCalled();
		},
	);
	it("omits internal build sandboxes from customer listings", async () => {
		asRole("owner");
		const common = {
			status: "running",
			image: "image",
			createdAt: new Date(),
			lastActiveAt: new Date(),
		};
		findSandboxes.mockResolvedValue([
			{ ...common, id: "build", externalId: "ploy-build:proj-1:hash" },
			{ ...common, id: "customer", externalId: "customer-box" },
		]);
		const res = await app.request("/projects/proj-1/sandboxes");
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ sandboxes: [{ id: "customer" }] });
	});

	describe("listing filters", () => {
		const common = {
			image: "image",
			createdAt: new Date(),
			lastActiveAt: new Date(),
			destroyedReason: null,
		};
		beforeEach(() => {
			asRole("developer");
			findSandboxes.mockResolvedValue([
				{ ...common, id: "live", externalId: "box", status: "running" },
				{
					...common,
					id: "private",
					externalId: "_ploy:private-execution:v2:physical",
					status: "running",
				},
			]);
		});

		it("lists only non-destroyed customer sandboxes by default", async () => {
			const res = await app.request("/projects/proj-1/sandboxes");
			expect(res.status).toBe(200);
			expect(findSandboxes).toHaveBeenCalledWith({
				where: { projectId: "proj-1", status: { ne: "destroyed" } },
			});
			const body = (await res.json()) as { sandboxes: { id: string }[] };
			expect(body.sandboxes.map((s) => s.id)).toEqual(["live"]);
		});

		it("includes destroyed sandboxes and their reason on request", async () => {
			findSandboxes.mockResolvedValue([
				{
					...common,
					id: "gone",
					externalId: "old-box",
					status: "destroyed",
					destroyedReason: "provider_missing",
				},
			]);
			const res = await app.request(
				"/projects/proj-1/sandboxes?includeDestroyed=true",
			);
			expect(res.status).toBe(200);
			expect(findSandboxes).toHaveBeenCalledWith({
				where: { projectId: "proj-1" },
			});
			expect(await res.json()).toMatchObject({
				sandboxes: [
					{
						id: "gone",
						status: "destroyed",
						destroyedReason: "provider_missing",
					},
				],
			});
		});

		it("filters by an explicit status, which overrides includeDestroyed", async () => {
			const res = await app.request(
				"/projects/proj-1/sandboxes?status=destroyed&includeDestroyed=false",
			);
			expect(res.status).toBe(200);
			expect(findSandboxes).toHaveBeenCalledWith({
				where: { projectId: "proj-1", status: { eq: "destroyed" } },
			});
		});

		it("rejects unknown filter values", async () => {
			expect(
				(await app.request("/projects/proj-1/sandboxes?status=gone")).status,
			).toBe(400);
			expect(
				(await app.request("/projects/proj-1/sandboxes?includeDestroyed=1"))
					.status,
			).toBe(400);
			expect(findSandboxes).not.toHaveBeenCalled();
		});
	});
});
