import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { sandboxRecipeRoutes } from "./sandbox-recipes.js";

import type { ServerTypes } from "@/vars.js";
import type * as DatabaseModule from "@meetploy/db";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	manager: vi.fn(),
	fetch: vi.fn(),
	userId: "independent-user" as string | undefined,
	token: "SYNTHETIC_PRIVATE_HELPER_TOKEN",
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: { query: { project: { findFirst: mocks.project } } },
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.manager,
}));
vi.mock("../lib/sandbox-service-client.js", () => ({
	getSandboxAuthToken: () => mocks.token,
	getSandboxServiceBaseUrl: () => "http://independent-private-sandbox.invalid",
}));
const org = "independent-org",
	project = "independent-project",
	op = "independent-op",
	source = "sha256:" + "a".repeat(64),
	hash = "sha256:" + "b".repeat(64),
	expiry = "2026-11-02T12:00:00.000000Z";
const pins = {
	organizationId: org,
	confirmation: project,
	expectedPhase: "setup",
	expectedSourceDigest: source,
	expectedRecipeHash: hash,
	expectedSandboxId: "bx_independent_known",
	expectedExpiresAt: expiry,
	expectedCasToken: "v1:400",
};
function payload(action = "artifact-upload") {
	return {
		operation: {
			id: op,
			organizationId: org,
			projectId: project,
			provider: "boat",
			sourceKind: "boat-setup",
			phase: "setup",
			sourceDigest: source,
			errorCode: null,
			primaryFailure: null,
			cleanupErrorCode: null,
			expiresAt: "2026-11-02T12:00:00.000Z",
			templateName: "ploy-project-" + "b".repeat(48),
			templateSnapshotId: null,
			provenance: null,
			machineCleanup: "not-started",
			verifiedIsolation: false,
		},
		maintenance: {
			version: 1,
			action,
			operationId: op,
			recipeHash: hash,
			sourceDigest: source,
			sandboxId: pins.expectedSandboxId,
			expiresAt: expiry,
			casToken: action === "view" ? "v1:400" : "v1:401",
			artifactsStaged: action !== "view",
			setupGateReleased: action === "setup-start",
			intent: null,
			status: action === "view" ? "ready" : "complete",
			observation:
				action === "setup-observe"
					? {
							providerState: "running",
							setupStatus: "done",
							holdsCreatorLogins: false,
							exitCode: null,
							guestReported: null,
						}
					: null,
		},
	};
}
function app() {
	const a = new OpenAPIHono<ServerTypes>();
	a.use("*", async (c, next) => {
		if (mocks.userId) {
			c.set("user", { id: mocks.userId } as never);
		}
		await next();
	});
	return a.route("/projects", sandboxRecipeRoutes);
}
function request(action = "artifact-upload", body: unknown = pins) {
	const path = `/projects/${project}/sandbox-recipes/${op}/${action === "view" ? "maintenance" : action}`;
	return action === "view"
		? app().request(path + "?organizationId=" + org)
		: app().request(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.userId = "independent-user";
	mocks.token = "SYNTHETIC_PRIVATE_HELPER_TOKEN";
	mocks.project.mockResolvedValue({ id: project, organizationId: org });
	mocks.manager.mockResolvedValue(undefined);
	mocks.fetch.mockImplementation(async (_url, options) =>
		Response.json(
			payload(
				options.method === "GET" ? "view" : String(_url).split("/").at(-1),
			),
		),
	);
	vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());
describe("independent public maintenance authorization and bounded projection", () => {
	test.each(["view", "artifact-upload", "setup-start", "setup-observe"])(
		"%s never reaches private helper without a user",
		async (action) => {
			mocks.userId = undefined;
			const r = await request(
				action,
				action === "setup-start" ? { ...pins, releaseSetupGate: true } : pins,
			);
			expect(r.status).toBe(401);
			expect(mocks.fetch).not.toHaveBeenCalled();
		},
	);
	test.each(["view", "artifact-upload", "setup-start", "setup-observe"])(
		"%s requires current organization manager before private IO",
		async (action) => {
			mocks.manager.mockRejectedValue(new HTTPException(403));
			const r = await request(
				action,
				action === "setup-start" ? { ...pins, releaseSetupGate: true } : pins,
			);
			expect(r.status).toBe(403);
			expect(mocks.fetch).not.toHaveBeenCalled();
		},
	);
	test("wrong project organization fails before private service", async () => {
		mocks.project.mockResolvedValue(undefined);
		expect((await request()).status).toBe(404);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test("exact confirmation is mandatory before private service", async () => {
		expect(
			(await request("artifact-upload", { ...pins, confirmation: "other" }))
				.status,
		).toBe(400);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test.each([
		{ script: "private" },
		{ path: "/arbitrary" },
		{ artifacts: [] },
		{ provider: "docker" },
		{ expectedUpdatedAt: "invented" },
		{ releaseSetupGate: true },
		{ projectId: "caller-scope" },
	])("upload rejects forbidden caller fields %j", async (extra) => {
		expect(
			(await request("artifact-upload", { ...pins, ...extra })).status,
		).toBe(400);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test.each([undefined, false, "true", 1])(
		"setup-start refuses non-literal or missing gate permission %j",
		async (flag) => {
			expect(
				(
					await request("setup-start", {
						...pins,
						...(flag === undefined ? {} : { releaseSetupGate: flag }),
					})
				).status,
			).toBe(400);
			expect(mocks.fetch).not.toHaveBeenCalled();
		},
	);
	test.each(["artifact-upload", "setup-start", "setup-observe"])(
		"%s forwards exact method/action/scope and never general advance",
		async (action) => {
			const r = await request(
				action,
				action === "setup-start" ? { ...pins, releaseSetupGate: true } : pins,
			);
			expect(r.status).toBe(200);
			expect(r.headers.get("cache-control")).toBe("no-store");
			expect(mocks.fetch).toHaveBeenCalledTimes(1);
			const [url, options] = mocks.fetch.mock.calls[0];
			expect(String(url)).toBe(
				`http://independent-private-sandbox.invalid/v1/recipes/${op}/${action}`,
			);
			expect(options.method).toBe("POST");
			expect(options.redirect).toBe("error");
			expect(JSON.parse(options.body)).toEqual({
				...pins,
				...(action === "setup-start" ? { releaseSetupGate: true } : {}),
				projectId: project,
			});
			expect(await r.text()).not.toContain(mocks.token);
		},
	);
	test("authoritative view is GET-only helper IO and does not claim new CAS revision", async () => {
		const r = await request("view");
		expect(r.status).toBe(200);
		const [url, options] = mocks.fetch.mock.calls[0];
		expect(String(url)).toContain(`/v1/recipes/${op}/maintenance?`);
		expect(String(url)).toContain("organizationId=" + org);
		expect(String(url)).toContain("projectId=" + project);
		expect(options.method).toBe("GET");
		expect(options.body).toBeUndefined();
	});
	test.each(["phase", "old CAS", "expiry", "scope", "source", "private extra"])(
		"private response %s mismatch cannot be projected as success",
		async (which) => {
			const value = payload();
			if (which === "phase") {
				value.operation.phase = "pending";
			}
			if (which === "old CAS") {
				value.maintenance.casToken = pins.expectedCasToken;
			}
			if (which === "expiry") {
				value.operation.expiresAt = "2026-11-03T12:00:00.000Z";
			}
			if (which === "scope") {
				value.maintenance.operationId = "other";
			}
			if (which === "source") {
				value.maintenance.sourceDigest = "sha256:" + "c".repeat(64);
			}
			if (which === "private extra") {
				(value.maintenance as unknown as Record<string, unknown>).privateLog =
					"SYNTHETIC_PRIVATE_DO_NOT_EXPORT";
			}
			mocks.fetch.mockResolvedValue(Response.json(value));
			const r = await request();
			expect(r.status).toBe(503);
			expect(await r.text()).not.toContain("SYNTHETIC_PRIVATE");
		},
	);
	test("unknown private failure body is never leaked and never retried", async () => {
		mocks.fetch.mockResolvedValue(
			new Response("SYNTHETIC_PRIVATE_PROVIDER_LOG_AND_TOKEN", { status: 500 }),
		);
		const r = await request();
		expect(r.status).toBe(409);
		expect(await r.text()).not.toContain("SYNTHETIC_PRIVATE");
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
	});
	test("private helper token missing cannot fall back to public auth or local runtime", async () => {
		mocks.token = "";
		expect((await request()).status).toBe(503);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
});
async function stickyUnknownCannotBecomePublicComplete() {
	const value = payload("setup-observe");
	value.maintenance.intent = {
		version: 1,
		id: "11111111-1111-4111-8111-111111111111",
		action: "setup-start",
		status: "unknown",
		acknowledgedArtifacts: [],
		gateReleased: false,
	} as never;
	value.maintenance.status = "complete";
	mocks.fetch.mockResolvedValue(Response.json(value));
	expect((await request("setup-observe")).status).toBe(503);
}
async function uploadCompleteRequiresStoredAckFlag() {
	const value = payload("artifact-upload");
	value.maintenance.artifactsStaged = false;
	mocks.fetch.mockResolvedValue(Response.json(value));
	expect((await request("artifact-upload")).status).toBe(503);
}
async function startCompleteRequiresStoredGateAck() {
	const value = payload("setup-start");
	value.maintenance.setupGateReleased = false;
	mocks.fetch.mockResolvedValue(Response.json(value));
	expect(
		(await request("setup-start", { ...pins, releaseSetupGate: true })).status,
	).toBe(503);
}
test(
	"public done observation cannot clear a durable unknown maintenance intent",
	stickyUnknownCannotBecomePublicComplete,
);
test(
	"public upload complete requires actual stored artifacts-staged acknowledgement",
	uploadCompleteRequiresStoredAckFlag,
);
test(
	"public setup-start complete requires actual stored gate-release acknowledgement",
	startCompleteRequiresStoredGateAck,
);
