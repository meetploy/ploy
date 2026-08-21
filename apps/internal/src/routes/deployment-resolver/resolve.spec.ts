import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, it, vi } from "vitest";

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

describe("deployment resolver response", () => {
	it("does not expose the auth signing key", async () => {
		const response = await app.request(path);

		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toMatchObject({
			authBinding: {
				bindingName: "PLOY_AUTH",
				databaseId: "auth-database-1",
			},
		});
		expect(JSON.stringify(body)).not.toContain("must-not-leak");
	});
});
