import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createResourceOwnerControlRoutes } from "./execution-resource-owner-routes.js";

const mocks = vi.hoisted(() => ({
	signer: vi.fn(),
	native: vi.fn(),
	certificate: vi.fn(),
}));
vi.mock("./execution-request-signer-bindings.js", () => ({
	readScopedRequestSignerContext: mocks.signer,
}));
vi.mock("./execution-resource-owner-certification.js", () => ({
	readNativeResourceOwnerSelection: mocks.native,
	readResourceOwnerCertification: mocks.certificate,
}));
function controlRouteTests() {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.stubEnv("SANDBOX_AUTH_TOKEN", "PUBLIC-server-token");
		mocks.signer.mockReturnValue({ bindingId: "PUBLIC-binding" });
		mocks.native.mockResolvedValue({
			native: { accountId: "PUBLIC-account", organizationId: "team_PUBLIC" },
		});
		mocks.certificate.mockResolvedValue({
			scope: { organizationId: "PUBLIC-org", projectId: "PUBLIC-project" },
		});
	});
	afterEach(() => vi.unstubAllEnvs());
	const scope = { organizationId: "PUBLIC-org", projectId: "PUBLIC-project" };
	const call = (path: string, body: unknown, token = "PUBLIC-server-token") =>
		createResourceOwnerControlRoutes().request(path, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
	it("requires the fixed internal API secret before any native or key metadata observation", async () => {
		expect((await call("/inspect", scope, "PUBLIC-user-token")).status).toBe(
			401,
		);
		expect(mocks.signer).not.toHaveBeenCalled();
		expect(mocks.native).not.toHaveBeenCalled();
	});
	it.each(["privateKey", "approvedBy", "native", "origin"])(
		"rejects caller supplied %s evidence",
		async (key) => {
			expect(
				(await call("/certification", { ...scope, [key]: "PUBLIC-forged" }))
					.status,
			).toBe(400);
			expect(mocks.certificate).not.toHaveBeenCalled();
		},
	);
	it("calls only closed actual observers with strict selectors", async () => {
		const response = await call("/inspect", {
			...scope,
			bindingId: "PUBLIC-binding",
		});
		expect(response.status).toBe(200);
		expect(mocks.signer).toHaveBeenCalledWith({
			...scope,
			bindingId: "PUBLIC-binding",
		});
		expect(mocks.native).toHaveBeenCalledWith(scope);
		expect((await response.json()).executionAuthorized).toBe(false);
		expect((await call("/certification", scope)).status).toBe(200);
		expect(mocks.certificate).toHaveBeenCalledWith(scope);
	});
}
describe("private resource-owner control transport", controlRouteTests);
