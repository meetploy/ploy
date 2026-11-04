import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as executionOperator from "@/services/execution-operator.js";

import {
	makeResourceOwnerCertification,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";
import {
	resourceOwnerFixture,
	resourceOwnerIssuerFixture,
} from "@meetploy/sandbox-core/testing/resource-owner";

import { resourceOwnerAdminRoutes } from "./resource-owner.js";

import type { ServerTypes } from "@/vars.js";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	policy: vi.fn(),
	manager: vi.fn(),
	approve: vi.fn(),
	revoke: vi.fn(),
	relay: vi.fn(),
	user: true,
}));
vi.mock("@meetploy/db", () => ({
	db: {
		query: {
			project: { findFirst: mocks.project },
			sandboxProjectPolicy: { findFirst: mocks.policy },
		},
	},
	ProjectStatus: { DELETED: "deleted" },
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.manager,
}));
vi.mock("../services/execution-resource-owner-grants.js", () => ({
	approveResourceOwnerGrant: mocks.approve,
	revokeResourceOwnerGrant: mocks.revoke,
}));
vi.mock("../services/execution-resource-owner-control.js", () => ({
	requestResourceOwnerControl: mocks.relay,
}));
const app = new Hono<ServerTypes>();
app.use("*", async (c, next) => {
	if (mocks.user) {
		c.set("user", {
			id: "PUBLIC-manager",
			name: "PUBLIC",
			email: "public@example.invalid",
			emailVerified: true,
			createdAt: new Date(),
			updatedAt: new Date(),
			image: null,
		});
	}
	await next();
});
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ code: "DENIED" }, error.status)
		: c.json({ code: "ERROR" }, 500),
);
app.route("/projects", resourceOwnerAdminRoutes);
const base = "/projects/PUBLIC-project/sandbox-policy/resource-owner";
function call(
	path = "",
	body?: unknown,
	method = body === undefined ? "GET" : "POST",
) {
	return app.request(base + path, {
		method,
		headers: {
			"content-type": "application/json",
			authorization: "Bearer PUBLIC-user-session",
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
function initializeAdminRoute() {
	vi.resetAllMocks();
	mocks.user = true;
	const f = resourceOwnerFixture();
	mocks.project.mockResolvedValue({
		id: f.grant.projectId,
		organizationId: f.grant.organizationId,
	});
	mocks.policy.mockResolvedValue({
		...f.facts.policy,
		organizationId: f.grant.organizationId,
		disabledAt: null,
	});
	mocks.manager.mockResolvedValue({ id: "PUBLIC-member", role: "owner" });
	mocks.approve.mockResolvedValue(f.grant);
	mocks.revoke.mockResolvedValue({ ...f.grant, status: "revoked" });
	mocks.relay.mockImplementation(async (_scope, action) =>
		action === "inspect"
			? { executionAuthorized: false, requestSigner: null, native: null }
			: {
					certificate: makeResourceOwnerCertification(
						resourceOwnerProjectionFromFacts(f.facts, f.grant),
						Date.now(),
					),
				},
	);
	return f;
}
function adminRouteTests() {
	beforeEach(initializeAdminRoute);
	it("reads own-project metadata without inventing unavailable observations", async () => {
		const response = await call();
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body.executionAuthorized).toBe(false);
		expect(body.requestSigner).toBeNull();
		expect(mocks.manager).toHaveBeenCalledWith("PUBLIC-manager", "PUBLIC-org");
		expect(mocks.relay).toHaveBeenCalledWith(
			{ projectId: "PUBLIC-project", organizationId: "PUBLIC-org" },
			"inspect",
			undefined,
		);
	});
	it.each(["anonymous", "nonmanager", "missing-project"])(
		"denies %s before privileged reads or writes",
		async (kind) => {
			if (kind === "anonymous") {
				mocks.user = false;
			}
			if (kind === "nonmanager") {
				mocks.manager.mockRejectedValue(new HTTPException(403));
			}
			if (kind === "missing-project") {
				mocks.project.mockResolvedValue(null);
			}
			expect((await call()).status).toBe(
				kind === "anonymous" ? 401 : kind === "nonmanager" ? 403 : 404,
			);
			expect(mocks.relay).not.toHaveBeenCalled();
			expect(mocks.approve).not.toHaveBeenCalled();
		},
	);
	it("derives scope and actual request authentication instead of accepting a caller approver", async () => {
		const f = resourceOwnerFixture();
		const input = {
			confirmation: f.grant.projectId,
			expectedPolicyRevision: 7,
			expectedGrantRevision: null,
			backend: f.grant.backend,
			native: {
				accountId: f.grant.native.accountId,
				organizationId: f.grant.native.organizationId,
			},
		};
		expect((await call("/approve", input)).status).toBe(200);
		const [request, selected] = mocks.approve.mock.calls[0];
		expect(request.headers.get("authorization")).toBe(
			"Bearer PUBLIC-user-session",
		);
		expect(selected).toEqual({
			...input,
			projectId: "PUBLIC-project",
			organizationId: "PUBLIC-org",
		});
	});
	it.each(["organizationId", "approvedBy", "privateKey"])(
		"rejects caller supplied %s without invoking grant approval",
		async (key) => {
			const f = resourceOwnerFixture();
			const body = {
				confirmation: f.grant.projectId,
				expectedPolicyRevision: 7,
				expectedGrantRevision: null,
				backend: f.grant.backend,
				native: {
					accountId: f.grant.native.accountId,
					organizationId: f.grant.native.organizationId,
				},
				[key]: "PUBLIC-forged",
			};
			expect((await call("/approve", body)).status).toBe(400);
			expect(mocks.approve).not.toHaveBeenCalled();
		},
	);
	it("certification accepts selectors only, never a supplied certificate", async () => {
		expect(
			(await call("/certification", { certificate: "PUBLIC-forged" })).status,
		).toBe(400);
		expect(mocks.relay).not.toHaveBeenCalled();
		const response = await call("/certification", {});
		expect(response.status).toBe(200);
		expect((await response.json()).certificate.scope.projectId).toBe(
			"PUBLIC-project",
		);
	});
	it("keeps revocation callable independently of the native inspection service", async () => {
		mocks.relay.mockRejectedValue(Error("PUBLIC-offline"));
		expect(
			(
				await call("/revoke", {
					confirmation: "PUBLIC-project",
					expectedPolicyRevision: 7,
					expectedGrantRevision: 1,
				})
			).status,
		).toBe(200);
		expect(mocks.relay).not.toHaveBeenCalled();
	});
	it.each(["organization", "policy"])(
		"does not return an old observation after concurrent %s drift even when the actor manages both scopes",
		async (kind) => {
			const f = resourceOwnerFixture();
			mocks.relay.mockImplementationOnce(async () => {
				if (kind === "organization") {
					mocks.project.mockResolvedValue({
						id: f.grant.projectId,
						organizationId: "PUBLIC-other-org",
					});
				} else {
					mocks.policy.mockResolvedValue({
						...f.facts.policy,
						organizationId: f.grant.organizationId,
						revision: 8,
						disabledAt: null,
					});
				}
				return {
					executionAuthorized: false,
					requestSigner: null,
					native: null,
				};
			});
			const response = await call();
			expect(response.status).toBe(409);
			expect(JSON.stringify(await response.json())).not.toContain(
				"certificate",
			);
		},
	);
	it.each(["enroll", "pin-registration"] as const)(
		"%s route chooses the operation itself and delegates only strict public metadata",
		async (operation) => {
			const f = resourceOwnerIssuerFixture();
			const result = {
				operation,
				mode: "preview",
				changed: false,
				existingExact: false,
				organizationId: f.grant.organizationId,
				projectId: f.grant.projectId,
				issuerId: f.issuer.id,
				sourceHead: "a".repeat(64),
				descriptorHash: "b".repeat(64),
				expectedPolicyRevision: 7,
				expectedGrantRevision: 1,
			};
			const invoked = vi
				.spyOn(executionOperator, "runExecutionOperator")
				.mockResolvedValue(result);
			const input = {
				mode: "preview",
				expectedPolicyRevision: 7,
				expectedGrantRevision: 1,
				expectedSourceHead: null,
				descriptorHash: null,
				issuer: f.issuer,
				...(operation === "pin-registration"
					? {
							registration: {
								provider: "boat",
								image: "PUBLIC-explicit-alias",
								platformControllerSha256: "c".repeat(64),
							},
						}
					: {}),
			};
			try {
				const response = await call(`/${operation}`, input);
				expect(response.status).toBe(200);
				expect(invoked).toHaveBeenCalledWith(
					expect.any(Request),
					operation,
					"PUBLIC-project",
					input,
				);
				expect((await response.json()).descriptorHash).toBe(
					result.descriptorHash,
				);
			} finally {
				invoked.mockRestore();
			}
		},
	);
	it("operator routes reject caller URL/reader/SQL/approver authority instead of passing it to the live adapter", async () => {
		const f = resourceOwnerIssuerFixture();
		const invoked = vi.spyOn(executionOperator, "runExecutionOperator");
		try {
			const input = {
				mode: "preview",
				expectedPolicyRevision: 7,
				expectedGrantRevision: 1,
				expectedSourceHead: null,
				descriptorHash: null,
				issuer: f.issuer,
				root: { readSourceContext: "PUBLIC-forged" },
				organizationId: "PUBLIC-other",
				sourceUrl: "https://attacker.invalid",
				client: "PUBLIC-SQL",
			};
			expect((await call("/enroll", input)).status).toBe(400);
			expect(invoked).not.toHaveBeenCalled();
		} finally {
			invoked.mockRestore();
		}
	});
}
describe("authenticated resource-owner admin API", adminRouteTests);
