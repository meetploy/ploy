import { describe, expect, test } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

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
