import { describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

// Docker's side (no claim) is covered in packages/sandbox-core launch-ttl.spec.
describe("which providers advertise the worker launch TTL", () => {
	test("Boat enforces it: create and resume send spec.ttlSeconds as the absolute TTL", () => {
		expect(new BoatRuntime({ api: {} as never }).enforcesLaunchTtl).toBe(true);
	});

	test("a 3 h launch reaches Boat unshortened, on create and on resume", async () => {
		const create = vi.fn().mockResolvedValue({ sandbox: { id: "bx_new" } });
		const resume = vi.fn().mockResolvedValue({});
		const spec = {
			id: "record",
			projectId: "project",
			image: "",
			volumeName: "",
			env: {},
			ttlSeconds: 10800,
			reserveCreation: async () => "create-key",
			onAllocated: async () => undefined,
		};
		await new BoatRuntime({
			api: {
				create,
				update: vi.fn().mockResolvedValue({}),
				get: vi.fn().mockResolvedValue({ sandbox: { state: "ready" } }),
			} as never,
			ttlSeconds: 600,
		}).launch(spec);
		expect(create.mock.calls[0][0].createSandboxRequest.ttlSeconds).toBe(10800);

		await new BoatRuntime({
			api: {
				resume,
				get: vi
					.fn()
					.mockResolvedValueOnce({
						sandbox: { state: "archived", snapshotAvailable: true },
					})
					.mockResolvedValue({
						sandbox: { state: "running", snapshotAvailable: true },
					}),
			} as never,
			ttlSeconds: 600,
		}).launch({ ...spec, previousHandle: "bx_slept" });
		expect(resume.mock.calls[0][0].resumeRequest.ttlSeconds).toBe(10800);
	});
});
