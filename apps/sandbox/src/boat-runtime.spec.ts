import { describe, expect, test } from "vitest";

import { BoatRuntime, isPrivateUrl } from "./boat-runtime.js";

// Unroutable base path: any request that slips past the guard fails loudly.
const runtime = new BoatRuntime({
	apiKey: "boat_test",
	basePath: "http://127.0.0.1:9/api/v1",
});

describe("BoatRuntime with a handle from another provider", () => {
	const dockerContainerId = "3f9c2a1b7e5d";

	test("reports it as missing so launch provisions a fresh sandbox", async () => {
		await expect(runtime.state(dockerContainerId)).resolves.toBe("missing");
	});

	test("stop and destroy are no-ops", async () => {
		await expect(runtime.stop(dockerContainerId)).resolves.toBeUndefined();
		await expect(runtime.destroy(dockerContainerId)).resolves.toBeUndefined();
	});
});

describe("BoatRuntime env handling", () => {
	test("rejects env names that would be interpolated into the shell", async () => {
		await expect(
			runtime.exec("bx_23456789", "true", { env: { "A;rm -rf /": "x" } }),
		).rejects.toThrow("Invalid environment variable name");
	});
});

describe("isPrivateUrl", () => {
	test("flags URLs only reachable inside the control plane's network", () => {
		for (const url of [
			"http://internal:80/ai",
			"http://localhost:4003/ai",
			"http://ploy-internal.default.svc.cluster.local/ai",
			"http://10.0.0.5/ai",
			"http://172.20.1.1/ai",
			"http://192.168.1.10/ai",
			"http://[::1]:4003/ai",
			"not a url",
		]) {
			expect(isPrivateUrl(url), url).toBe(true);
		}
	});

	test("accepts public URLs", () => {
		for (const url of [
			"https://api.meetploy.com/ai",
			"https://8.8.8.8/ai",
			"https://172.32.0.1/ai",
		]) {
			expect(isPrivateUrl(url), url).toBe(false);
		}
	});
});
