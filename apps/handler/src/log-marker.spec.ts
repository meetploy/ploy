import { afterEach, describe, expect, it, vi } from "vitest";

describe("log markers", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("verifies a marker it signed and rejects any change", async () => {
		const { requestScopeMarker, verifyRequestScope } = await import(
			"./log-marker.js"
		);
		const { __ployRequestScope: marker } = await requestScopeMarker(
			"req",
			"dep",
		);

		expect(await verifyRequestScope(marker)).toEqual({
			requestId: "req",
			deploymentId: "dep",
		});
		expect(
			await verifyRequestScope({ ...marker, deploymentId: "other" }),
		).toBeNull();
		expect(await verifyRequestScope({ ...marker, sig: "zz" })).toBeNull();
	});

	it("does not accept a scope signature as a service-call signature", async () => {
		const { signMarker, verifyServiceCall } = await import("./log-marker.js");
		const sig = await signMarker("scope", ["a", "b", "c", "d"]);

		expect(
			await verifyServiceCall({
				requestId: "a",
				deploymentId: "b",
				host: "c",
				callerDeploymentId: "d",
				sig,
			}),
		).toBeNull();
	});

	it("logs requests unsigned instead of failing them without a secret", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("PLOY_AI_TOKEN_SECRET", "");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { requestScopeMarker, verifyRequestScope } = await import(
			"./log-marker.js"
		);

		const { __ployRequestScope: marker } = await requestScopeMarker(
			"req",
			"dep",
		);

		expect(marker.sig).toBe("");
		expect(await verifyRequestScope(marker)).toBeNull();
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});
});
