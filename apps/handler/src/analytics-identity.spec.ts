import { describe, expect, it } from "vitest";

import {
	isScopedPathAllowed,
	runtimeServiceScopes,
	scopeServiceRequest,
} from "./scoped-service.js";
import { authProxyHeaders } from "./serve.js";

describe("verified analytics capability boundary", () => {
	const props = runtimeServiceScopes({
		organizationId: "org",
		projectId: "project",
		deploymentId: "deployment",
		databaseIds: [],
		brokerResources: [],
		hasAuthBinding: true,
		hasEmailBinding: false,
		hasAssetsBinding: false,
	}).internal!;
	it("rejects customer auth binding access even with forged browser markers and encoded paths", () => {
		for (const suffix of [
			"analytics/consent",
			"analytics/grant",
			"analytics/events",
			"analytics/revoke",
			"%61nalytics/consent",
			"analytics%2fgrant",
		]) {
			const path = `/runtime/project/deployment/auth/${suffix}`;
			expect(isScopedPathAllowed(props, path), path).toBe(false);
			expect(
				scopeServiceRequest(
					new Request(`http://internal${path}`, {
						headers: {
							"X-Ploy-Auth-Transport": "browser",
							"X-Ploy-Public-Origin": "https://forged.example",
						},
					}),
					props,
				),
			).toBeNull();
		}
		expect(
			isScopedPathAllowed(props, "/runtime/project/deployment/auth/me"),
		).toBe(true);
	});
	it("pins the browser transport in the trusted handler instead of forwarding client claims", () => {
		const headers = authProxyHeaders(
			new Request("https://app.example/_ploy/auth/analytics/consent", {
				headers: {
					"X-Ploy-Auth-Transport": "worker",
					"X-Ploy-Public-Origin": "https://forged.example",
					"X-Ploy-Project-Id": "other",
					Cookie: "ploy_session=session",
					Origin: "https://app.example",
				},
			}),
			{
				requestId: "request",
				attemptId: "attempt",
				publicOrigin: "https://app.example",
			},
		);
		expect(headers["X-Ploy-Auth-Transport"]).toBe("browser");
		expect(headers["X-Ploy-Public-Origin"]).toBe("https://app.example");
		expect(headers["X-Ploy-Project-Id"]).toBeUndefined();
		expect(headers.Cookie).toBe("ploy_session=session");
	});
});
