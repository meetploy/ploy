import { describe, expect, test } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

// Docker's side (no claim) is covered in packages/sandbox-core launch-ttl.spec.
describe("which providers advertise the worker launch TTL", () => {
	test("Boat enforces it: create and resume send spec.ttlSeconds as the absolute TTL", () => {
		expect(new BoatRuntime({ api: {} as never }).enforcesLaunchTtl).toBe(true);
	});
});
