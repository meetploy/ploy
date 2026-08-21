import { OpenAPIHono } from "@hono/zod-openapi";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
	createInternalApiAuthHeaders,
	getInternalApiSecret,
} from "@meetploy/shared";

import { resolveRoutes } from "./resolve.js";

vi.mock("@/services/deployment-resolver.js", () => ({
	resolveDeployment: vi.fn().mockResolvedValue({
		projectId: "project-1",
		deploymentId: "deployment-1",
		projectKind: "dynamic",
		organizationId: "organization-1",
		authBinding: {
			bindingName: "PLOY_AUTH",
			databaseId: "auth-database-1",
			jwtSecret: "must-not-leak",
		},
	}),
	resolveRuntimeDeployment: vi.fn().mockResolvedValue({
		projectId: "project-1",
		deploymentId: "deployment-1",
		projectKind: "dynamic",
		organizationId: "organization-1",
	}),
}));

const app = new OpenAPIHono();
app.route("/deployment-resolver", resolveRoutes);

const path = "/deployment-resolver/resolve?url=project.example.com";
const url = `http://localhost${path}`;

describe("deployment resolver authentication", () => {
	beforeEach(() => {
		vi.unstubAllEnvs();
	});

	it("rejects unauthenticated requests", async () => {
		const response = await app.request(path);

		expect(response.status).toBe(401);
	});

	it("accepts a request signed for its exact resolver target", async () => {
		const secret = getInternalApiSecret(undefined, "test");
		const headers = await createInternalApiAuthHeaders("GET", url, secret);

		const response = await app.request(path, { headers });

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			authBinding: {
				bindingName: "PLOY_AUTH",
				databaseId: "auth-database-1",
			},
		});
		const body = await app.request(path, { headers });
		expect(await body.text()).not.toContain("must-not-leak");
	});

	it("fails closed when the production secret is missing", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("PLOY_INTERNAL_API_SECRET", "");

		const response = await app.request(path);

		expect(response.status).toBe(503);
	});
});
