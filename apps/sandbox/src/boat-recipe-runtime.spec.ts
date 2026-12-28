import { describe, expect, test, vi } from "vitest";

import { BoatRuntime } from "./boat-runtime.js";

import type { BoatApi } from "@boatdev/sdk";

const spec = {
	id: "sandbox-test",
	projectId: "project-test",
	image: "",
	volumeName: "",
	env: {},
	reserveCreation: async () => "fixture-persisted-create-key",
	onAllocated: async () => undefined,
};

function fixture() {
	const api = {
		get: vi.fn().mockResolvedValue({ sandbox: { state: "ready" } }),
		create: vi.fn().mockResolvedValue({ sandbox: { id: "bx_testtest" } }),
		update: vi.fn().mockResolvedValue({}),
		getNamedSnapshot: vi.fn().mockResolvedValue({
			snapshot: { status: "ready", snapshotId: "snapshot-project" },
		}),
	};
	const runtime = new BoatRuntime({
		api: api as unknown as BoatApi,
		template: "global-default",
		templateSnapshotId: "snapshot-global",
	});
	return { api, runtime };
}

describe("Boat recipe launch safety", () => {
	test.each(["task-supervisor", "minimal-supervisor"] as const)(
		"rejects %s even when an existing machine could be reused",
		async (capabilityProfile) => {
			const { api, runtime } = fixture();
			// Boat cannot bound guest capabilities, so no supervisor profile is accepted.
			await expect(
				runtime.launch({
					...spec,
					capabilityProfile,
					previousHandle: "bx_previous",
				}),
			).rejects.toThrow("task-supervisor isolation is not verified");
			expect(api.get).not.toHaveBeenCalled();
			expect(api.create).not.toHaveBeenCalled();
		},
	);

	test("does not claim that a digest-pinned OCI image runs on Boat", async () => {
		const { api, runtime } = fixture();
		await expect(
			runtime.launch({
				...spec,
				image: `registry.example/task@sha256:${"a".repeat(64)}`,
				previousHandle: "bx_previous",
			}),
		).rejects.toThrow("OCI");
		expect(api.get).not.toHaveBeenCalled();
		expect(api.create).not.toHaveBeenCalled();
	});

	test.each([
		{ template: "project-template" },
		{ templateSnapshotId: "snapshot-project" },
		{ template: "", templateSnapshotId: "" },
	])(
		"requires both nonempty per-launch template and pin: %j",
		async (override) => {
			const { api, runtime } = fixture();
			await expect(runtime.launch({ ...spec, ...override })).rejects.toThrow(
				"template and snapshot pin",
			);
			expect(api.create).not.toHaveBeenCalled();
		},
	);

	test("uses the project template and pin without altering the global default", async () => {
		const { api, runtime } = fixture();
		await runtime.launch({
			...spec,
			template: "project-template",
			templateSnapshotId: "snapshot-project",
		});
		expect(api.getNamedSnapshot).toHaveBeenCalledWith({
			name: "project-template",
		});
		expect(api.create).toHaveBeenCalledWith(
			expect.objectContaining({
				createSandboxRequest: expect.objectContaining({
					from: "project-template",
					noEnv: true,
				}),
			}),
			expect.any(Function),
		);
		await expect(runtime.launch(spec)).rejects.toThrow("snapshot-global");
		expect(api.getNamedSnapshot).toHaveBeenLastCalledWith({
			name: "global-default",
		});
	});
});

test("project template drift during create preserves the persisted allocation for cleanup", async () => {
	const { api, runtime } = fixture();
	api.getNamedSnapshot
		.mockResolvedValueOnce({
			snapshot: { status: "ready", snapshotId: "snapshot-project" },
		})
		.mockResolvedValueOnce({
			snapshot: { status: "ready", snapshotId: "snapshot-project" },
		})
		.mockResolvedValue({
			snapshot: { status: "ready", snapshotId: "changed" },
		});
	const destroy = vi.spyOn(runtime, "destroy").mockResolvedValue(undefined);
	await expect(
		runtime.launch({
			...spec,
			template: "project-template",
			templateSnapshotId: "snapshot-project",
		}),
	).rejects.toThrow("changed");
	expect(destroy).not.toHaveBeenCalled();
});

test("project template drift during resume is rejected without deleting existing work", async () => {
	const { api, runtime } = fixture();
	api.getNamedSnapshot
		.mockResolvedValueOnce({
			snapshot: { status: "ready", snapshotId: "snapshot-project" },
		})
		.mockResolvedValue({
			snapshot: { status: "ready", snapshotId: "changed" },
		});
	const destroy = vi.spyOn(runtime, "destroy");
	await expect(
		runtime.launch({
			...spec,
			template: "project-template",
			templateSnapshotId: "snapshot-project",
			previousHandle: "bx_existing",
		}),
	).rejects.toThrow("changed");
	expect(api.create).not.toHaveBeenCalled();
	expect(destroy).not.toHaveBeenCalled();
});

test("a bounded native resume cannot fall back to a larger unapproved machine", async () => {
	const resume = vi
		.fn()
		.mockRejectedValueOnce(new Error("type_too_small: disk does not fit"))
		.mockResolvedValue({});
	const api = {
		getNamedSnapshot: vi.fn().mockResolvedValue({
			snapshot: { status: "ready", snapshotId: "snapshot-project" },
		}),
		get: vi
			.fn()
			.mockResolvedValueOnce({
				sandbox: { state: "archived", snapshotAvailable: true },
			})
			.mockResolvedValueOnce({
				sandbox: { state: "archived", snapshotAvailable: true },
			})
			.mockResolvedValue({
				sandbox: { state: "ready", snapshotAvailable: true },
			}),
		resume,
		create: vi.fn(),
	};
	const runtime = new BoatRuntime({
		api: api as unknown as BoatApi,
		machineType: "large",
		ttlSeconds: 86400,
	});
	const destroy = vi.spyOn(runtime, "destroy");
	await expect(
		runtime.launch({
			...spec,
			image: "boat-template:snapshot-project",
			template: "project-template",
			templateSnapshotId: "snapshot-project",
			machineType: "small",
			ttlSeconds: 600,
			previousHandle: "bx_existing",
		}),
	).rejects.toThrow("type_too_small");
	expect(resume).toHaveBeenCalledOnce();
	expect(resume).toHaveBeenCalledWith(
		expect.objectContaining({
			sandboxId: "bx_existing",
			resumeRequest: expect.objectContaining({
				type: "small",
				ttlSeconds: 600,
				noEnv: true,
			}),
		}),
	);
	expect(api.create).not.toHaveBeenCalled();
	expect(destroy).not.toHaveBeenCalled();
});

test.each([
	["with a recipe", "boat-template:snapshot-project"],
	["without a recipe", ""],
])(
	"a size the caller asked for is never replaced by another one at resume, %s",
	async (_name, image) => {
		const resume = vi
			.fn()
			.mockRejectedValueOnce(new Error("type_too_small: disk does not fit"))
			.mockResolvedValue({});
		const api = {
			get: vi.fn().mockResolvedValue({
				sandbox: { state: "archived", snapshotAvailable: true },
			}),
			resume,
			create: vi.fn(),
		};
		const runtime = new BoatRuntime({ api: api as unknown as BoatApi });
		const destroy = vi.spyOn(runtime, "destroy");
		await expect(
			runtime.launch({
				...spec,
				image,
				machineType: "default",
				requireMachineType: true,
				previousHandle: "bx_existing",
			}),
		).rejects.toThrow("type_too_small");
		expect(resume).toHaveBeenCalledOnce();
		expect(resume.mock.calls[0][0].resumeRequest.type).toBe("default");
		expect(api.create).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
	},
);
