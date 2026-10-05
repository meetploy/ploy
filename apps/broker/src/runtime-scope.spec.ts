import { describe, expect, it } from "vitest";

import {
	applyRuntimeResourceScope,
	extractRuntimeAction,
	resolveRuntimeDeploymentHost,
} from "./runtime-scope.js";

describe("resolveRuntimeDeploymentHost", () => {
	it("preserves a normalized host captured by the private worker facade", () => {
		expect(
			resolveRuntimeDeploymentHost(
				"App.Customer.Example",
				"project.ploy.example",
			),
		).toBe("app.customer.example");
	});

	it("falls back to the canonical host for malformed runtime metadata", () => {
		expect(
			resolveRuntimeDeploymentHost(
				"customer.example/path",
				"project.ploy.example",
			),
		).toBe("project.ploy.example");
	});
});

describe("applyRuntimeResourceScope", () => {
	it("overwrites all caller-controlled scope and delivery fields", () => {
		const payload = applyRuntimeResourceScope(
			{
				organizationId: "foreign-org",
				projectId: "foreign-project",
				sourceProjectId: "foreign-source",
				sourceDeploymentId: "foreign-deployment",
				deploymentHost: "attacker.example",
				queueId: "foreign-queue",
				queueName: "foreign-name",
				payload: { ok: true },
			},
			{
				organizationId: "bound-org",
				projectId: "bound-project",
				deploymentId: "bound-deployment",
				deploymentHost: "project.example",
				resourceId: "bound-queue",
				resourceName: "orders",
				resourceIdField: "queueId",
				resourceNameField: "queueName",
			},
		);

		expect(payload).toMatchObject({
			organizationId: "bound-org",
			projectId: "bound-project",
			sourceProjectId: "bound-project",
			sourceDeploymentId: "bound-deployment",
			deploymentHost: "project.example",
			queueId: "bound-queue",
			queueName: "orders",
			payload: { ok: true },
		});
	});
});

describe("extractRuntimeAction", () => {
	it("extracts single and nested runtime actions", () => {
		expect(
			extractRuntimeAction(
				"/runtime/org/project/deployment/workflow/id/name/status",
			),
		).toBe("status");
		expect(
			extractRuntimeAction(
				"/runtime/org/project/deployment/workflow/id/name/step/start",
			),
		).toBe("step/start");
	});
});
