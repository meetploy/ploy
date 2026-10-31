import { describe, expect, it } from "vitest";

import { userWorkerDeploymentId, workerBindingIdentity } from "./worker-id.js";

describe("worker binding identity", () => {
	const enabled = {
		authBinding: { bindingName: "AUTH", databaseId: "auth-db" },
		databaseBindings: [{ bindingName: "AUTH", databaseId: "auth-db" }],
	};
	it("loads a fresh worker when auth or its database capability is removed", () => {
		expect(workerBindingIdentity(enabled)).not.toBe(workerBindingIdentity({}));
		expect(workerBindingIdentity(enabled)).not.toBe(
			workerBindingIdentity({ databaseBindings: enabled.databaseBindings }),
		);
		expect(workerBindingIdentity(enabled)).not.toBe(
			workerBindingIdentity({ authBinding: enabled.authBinding }),
		);
	});
	it("does not reload workers just because database bindings change order", () => {
		const other = { bindingName: "APP", databaseId: "app-db" };
		expect(
			workerBindingIdentity({
				databaseBindings: [...enabled.databaseBindings, other],
			}),
		).toBe(
			workerBindingIdentity({
				databaseBindings: [other, ...enabled.databaseBindings],
			}),
		);
	});
	it("keeps deployment attribution when the loader ID includes capability or service suffixes", () => {
		expect(userWorkerDeploymentId("d-project-deployment")).toBe("deployment");
		expect(
			userWorkerDeploymentId(
				`d-project-deployment-bindings:${workerBindingIdentity(enabled)}`,
			),
		).toBe("deployment");
		expect(userWorkerDeploymentId("d-project-deployment-sv0:target")).toBe(
			"deployment",
		);
		expect(userWorkerDeploymentId("handler")).toBeUndefined();
	});
});
