import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { NATIVE_SETUP_DIAGNOSTIC_V1 as diagnosticProducer } from "@meetploy/shared";

import { sandboxRecipeRoutes } from "./sandbox-recipes.js";

import type { ServerTypes } from "@/vars.js";
import type * as DatabaseModule from "@meetploy/db";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	authorize: vi.fn(),
	fetch: vi.fn(),
	userId: "user-fixture" as string | undefined,
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: { query: { project: { findFirst: mocks.project } } },
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.authorize,
}));
vi.mock("../lib/sandbox-service-client.js", () => ({
	getSandboxAuthToken: () => "private-platform-key",
	getSandboxServiceBaseUrl: () => "http://sandbox.internal",
}));

const input = {
	organizationId: "org-fixture",
	confirmation: "project-fixture",
	sourceKind: "boat-setup",
	idempotencyKey: "operation-key-fixture",
	setupScript: "printf fixture",
	sourceDigest: `sha256:${"a".repeat(64)}`,
	runtimeBundleDigest: `sha256:${"b".repeat(64)}`,
	cliVersions: { fixture: "1.2.3" },
	artifacts: [
		{
			name: "runtime.mjs",
			sha256: `sha256:${"b".repeat(64)}`,
			contentBase64: "Zml4dHVyZQ==",
		},
	],
};
const operation = {
	id: "operation-fixture",
	organizationId: "org-fixture",
	projectId: "project-fixture",
	provider: "boat",
	sourceKind: "boat-setup",
	phase: "pending",
	sourceDigest: input.sourceDigest,
	errorCode: null,
	expiresAt: new Date().toISOString(),
	templateName: "ploy-project-fixture",
	templateSnapshotId: null,
	provenance: null,
	verifiedIsolation: false,
};
function app() {
	const app = new OpenAPIHono<ServerTypes>();
	app.use("*", async (c, next) => {
		if (mocks.userId) {
			c.set("user", { id: mocks.userId } as never);
		}
		await next();
	});
	return app.route("/projects", sandboxRecipeRoutes);
}
function prepare(body = input) {
	return app().request("/projects/project-fixture/sandbox-recipes", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.userId = "user-fixture";
	mocks.project.mockResolvedValue({
		id: "project-fixture",
		organizationId: "org-fixture",
	});
	mocks.authorize.mockResolvedValue(undefined);
	mocks.fetch.mockResolvedValue(Response.json({ operation }));
	vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("authenticated project native recipe API", () => {
	test("requires platform user authentication", async () => {
		mocks.userId = undefined;
		expect((await prepare()).status).toBe(401);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test("project org is pinned from current ownership, not arbitrary request scope", async () => {
		mocks.project.mockResolvedValue(undefined);
		expect((await prepare()).status).toBe(404);
		expect(mocks.project).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					id: "project-fixture",
					organizationId: "org-fixture",
				}),
			}),
		);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test("requires owner/admin before any private service operation", async () => {
		mocks.authorize.mockRejectedValue(new HTTPException(403));
		expect((await prepare()).status).toBe(403);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test("requires explicit exact project confirmation", async () => {
		expect((await prepare({ ...input, confirmation: "other" })).status).toBe(
			400,
		);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	test.each([
		{ image: "registry/task@sha256:fake" },
		{ templateSnapshotId: "arbitrary-snapshot" },
		{ provenance: { verifiedIsolation: true } },
		{ capAdd: ["SYS_ADMIN"] },
	])(
		"does not accept caller-asserted image/snapshot/provenance/capabilities %j",
		async (extra) => {
			expect((await prepare({ ...input, ...extra })).status).toBe(400);
			expect(mocks.fetch).not.toHaveBeenCalled();
		},
	);
	test("forwards only to configured private platform service with static helper auth", async () => {
		const response = await prepare();
		expect(response.status).toBe(200);
		const [url, options] = mocks.fetch.mock.calls[0];
		expect(String(url)).toBe("http://sandbox.internal/v1/recipes/prepare");
		expect(options.headers.Authorization).toBe("Bearer private-platform-key");
		expect(JSON.parse(options.body)).toMatchObject({
			organizationId: "org-fixture",
			projectId: "project-fixture",
		});
		const text = await response.text();
		expect(text).not.toContain(input.setupScript);
		expect(text).not.toContain(input.artifacts[0].contentBase64);
	});
	test("rejects a mismatched service scope even after platform authorization", async () => {
		mocks.fetch.mockResolvedValue(
			Response.json({
				operation: { ...operation, projectId: "another-project" },
			}),
		);
		expect((await prepare()).status).toBe(503);
	});
	test("GET status is read-only and does not forward confirmation or artifact bytes", async () => {
		const response = await app().request(
			"/projects/project-fixture/sandbox-recipes/operation-fixture?organizationId=org-fixture",
		);
		expect(response.status).toBe(200);
		const [url, options] = mocks.fetch.mock.calls[0];
		expect(String(url)).toContain("projectId=project-fixture");
		expect(String(url)).toContain("organizationId=org-fixture");
		expect(options.method).toBe("GET");
		expect(options.body).toBeUndefined();
	});
});

describe("recipe activation echoes the project's approved Boat TTL", () => {
	const policy = (ttlSeconds: number) => ({
		provider: "boat",
		sourceKind: "boat-setup",
		image: null,
		templateName: "ploy-project-fixture",
		templateSnapshotId: "snapshot-fixture",
		capabilityProfile: "isolated",
		revision: 3,
		executionLimits: { machineType: "small", ttlSeconds },
		verifiedImageIsolation: false,
	});
	function activate() {
		return app().request(
			"/projects/project-fixture/sandbox-recipes/operation-fixture/activate",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					organizationId: "org-fixture",
					confirmation: "project-fixture",
				}),
			},
		);
	}
	test.each([1800, 3600, 10800])(
		"reactivation with a raised stored TTL of %i s succeeds and echoes it",
		async (ttlSeconds) => {
			mocks.fetch.mockResolvedValue(
				Response.json({
					operation: { ...operation, phase: "active" },
					policy: policy(ttlSeconds),
				}),
			);
			const response = await activate();
			expect(response.status).toBe(200);
			const body = await response.json();
			expect(body.policy.executionLimits).toEqual({
				machineType: "small",
				ttlSeconds,
			});
			const [url] = mocks.fetch.mock.calls[0];
			expect(String(url)).toBe(
				"http://sandbox.internal/v1/recipes/operation-fixture/activate",
			);
		},
	);
	test("a stored TTL above 10800 s is still rejected", async () => {
		mocks.fetch.mockResolvedValue(
			Response.json({
				operation: { ...operation, phase: "active" },
				policy: policy(10801),
			}),
		);
		expect((await activate()).status).toBe(503);
	});
});

describe("native recipe failure receipt API projection", () => {
	const failure = {
		version: 1,
		code: "boat_recipe_setup_failed",
		operationId: operation.id,
		sourceDigest: operation.sourceDigest,
		phase: "setup",
		observedAt: "2026-10-31T23:50:29.360Z",
		providerState: "ready",
		setupStatus: "failed",
		exitCode: null,
	};
	const status = () =>
		app().request(
			"/projects/project-fixture/sandbox-recipes/operation-fixture?organizationId=org-fixture",
		);
	test("preserves sanitized primary and cleanup metadata through the public boundary", async () => {
		mocks.fetch.mockResolvedValue(
			Response.json({
				operation: {
					...operation,
					phase: "failed",
					errorCode: "boat_recipe_setup_failed",
					primaryFailure: failure,
					cleanupErrorCode: "boat_provider_retryable",
				},
			}),
		);
		const response = await status();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			operation: {
				primaryFailure: failure,
				cleanupErrorCode: "boat_provider_retryable",
				verifiedIsolation: false,
			},
		});
	});
	test("legacy service metadata explicitly reports that no receipt is retained", async () => {
		const response = await status();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			operation: { primaryFailure: null, cleanupErrorCode: null },
		});
	});
	test.each([
		{ operationId: "foreign-operation" },
		{ sourceDigest: `sha256:${"c".repeat(64)}` },
		{ exitCode: "7" },
		{ exitCode: -1 },
		{ exitCode: 256 },
		{ stderr: "private-provider-output-do-not-return" },
	])(
		"rejects malformed or differently bound private failure receipts: %j",
		async (extra) => {
			mocks.fetch.mockResolvedValue(
				Response.json({
					operation: {
						...operation,
						phase: "failed",
						primaryFailure: { ...failure, ...extra },
					},
				}),
			);
			const response = await status();
			expect(response.status).toBe(503);
			expect(await response.text()).not.toContain("private-provider-output");
		},
	);
});

describe("guest-reported recipe diagnostics are not provider or isolation proof", () => {
	const guestReported = {
		version: 1,
		kind: "guest-reported",
		producer: diagnosticProducer.producer,
		sourceSha256: diagnosticProducer.bodySha256,
		phase: "complete",
		exitCode: 0,
	};
	const primaryFailure = {
		version: 1,
		code: "boat_recipe_setup_failed",
		operationId: operation.id,
		sourceDigest: `sha256:${diagnosticProducer.entrySha256}`,
		phase: "setup",
		observedAt: "2026-10-31T23:50:29.360Z",
		providerState: "ready",
		setupStatus: "failed",
		exitCode: null,
		guestReported,
	};
	const failedOperation = {
		...operation,
		sourceDigest: primaryFailure.sourceDigest,
		phase: "failed",
		errorCode: "boat_recipe_setup_failed",
		primaryFailure,
	};
	const status = () =>
		app().request(
			"/projects/project-fixture/sandbox-recipes/operation-fixture?organizationId=org-fixture",
		);
	test("guest completion preserves contradictory SDK failure and unknown provider exit", async () => {
		mocks.fetch.mockResolvedValue(
			Response.json({ operation: failedOperation }),
		);
		const response = await status();
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			operation: {
				phase: "failed",
				verifiedIsolation: false,
				primaryFailure: {
					setupStatus: "failed",
					exitCode: null,
					guestReported,
				},
			},
		});
	});
	test.each([
		{ sourceSha256: diagnosticProducer.entrySha256 },
		{ producer: "unknown-producer" },
		{ kind: "provider-verified" },
		{ phase: "arbitrary-private-error" },
		{ exitCode: "127" },
		{ exitCode: 256 },
		{ stderr: "private-provider-output-do-not-return" },
	])("rejects malformed or unbound guest projections: %j", async (extra) => {
		mocks.fetch.mockResolvedValue(
			Response.json({
				operation: {
					...failedOperation,
					primaryFailure: {
						...primaryFailure,
						guestReported: { ...guestReported, ...extra },
					},
				},
			}),
		);
		const response = await status();
		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain("private-provider-output");
	});
	test("a known body frame cannot authorize an unknown entry wrapper", async () => {
		const sourceDigest = `sha256:${"d".repeat(64)}`;
		mocks.fetch.mockResolvedValue(
			Response.json({
				operation: {
					...failedOperation,
					sourceDigest,
					primaryFailure: { ...primaryFailure, sourceDigest },
				},
			}),
		);
		expect((await status()).status).toBe(503);
	});
});

test("numeric guest information cannot masquerade as a verified provider exit", async () => {
	mocks.fetch.mockResolvedValue(
		Response.json({
			operation: {
				...operation,
				phase: "failed",
				primaryFailure: {
					version: 1,
					code: "boat_recipe_setup_failed",
					operationId: operation.id,
					sourceDigest: operation.sourceDigest,
					phase: "setup",
					observedAt: "2026-10-31T23:50:29.360Z",
					providerState: "ready",
					setupStatus: "failed",
					exitCode: 7,
					guestReported: null,
				},
			},
		}),
	);
	const response = await app().request(
		"/projects/project-fixture/sandbox-recipes/operation-fixture?organizationId=org-fixture",
	);
	expect(response.status).toBe(503);
});

describe("activation at an expected revision", () => {
	const activate = (expectedRevision?: unknown) =>
		app().request(
			"/projects/project-fixture/sandbox-recipes/operation-fixture/activate",
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					organizationId: "org-fixture",
					confirmation: "project-fixture",
					expectedRevision,
				}),
			},
		);
	test("uses a path that an older recipe service does not have", async () => {
		expect((await activate(7)).status).toBe(200);
		const [url, options] = mocks.fetch.mock.calls[0];
		expect(String(url)).toBe(
			"http://sandbox.internal/v1/recipes/operation-fixture/activate-expected",
		);
		expect(JSON.parse(options.body)).toMatchObject({ expectedRevision: 7 });
	});
	test.each([404, 409])("says that a %i activated nothing", async (status) => {
		mocks.fetch.mockResolvedValue(new Response("private", { status }));
		const response = await activate(7);
		expect(response.status).toBe(status);
		expect(await response.text()).toMatch(/^Nothing was activated: /);
		expect(mocks.fetch).toHaveBeenCalledOnce();
	});
	test.each([0, -1, 1.5, "7", null])("refuses %j", async (revision) => {
		expect((await activate(revision)).status).toBe(400);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
});
