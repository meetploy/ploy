import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSandboxPolicyCommand } from "./sandbox-policy.js";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	put: vi.fn(),
	remove: vi.fn(),
}));
vi.mock("../../lib/api-client.js", () => ({
	getApiClient: async () => ({
		GET: mocks.get,
		PUT: mocks.put,
		DELETE: mocks.remove,
	}),
	ApiClientError: class extends Error {
		public constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));
beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "log").mockImplementation(() => {});
	for (const method of [mocks.get, mocks.put, mocks.remove]) {
		method.mockResolvedValue({
			data: { policy: { verifiedImageIsolation: false } },
			response: new Response(null, { status: 200 }),
		});
	}
});
afterEach(() => vi.restoreAllMocks());
async function run(args: string[]) {
	const command = createSandboxPolicyCommand()
		.exitOverride()
		.configureOutput({ writeErr: () => {} });
	await command.parseAsync(args, { from: "user" });
}
const image = `ghcr.io/example/runtime@sha256:${"a".repeat(64)}`;

function policyCliTests() {
	test("get targets exactly the requested project", async () => {
		await run(["get", "project", "--json"]);
		expect(mocks.get).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy",
			{ params: { path: { projectId: "project" } } },
		);
		expect(console.log).toHaveBeenCalledWith(
			'{"policy":{"verifiedImageIsolation":false}}',
		);
	});
	test("set defaults to no capability additions and confirms the project", async () => {
		await run(["set", "project", "--image", image, "--confirm", "project"]);
		expect(mocks.put).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy",
			{
				params: { path: { projectId: "project" } },
				body: {
					provider: "docker",
					image,
					capabilityProfile: "isolated",
					confirmation: "project",
				},
			},
		);
	});
	test("supervisor requires the explicit fixed profile", async () => {
		await run([
			"set",
			"project",
			"--image",
			image,
			"--capability-profile",
			"task-supervisor",
			"--confirm",
			"project",
		]);
		expect(mocks.put.mock.calls[0][1].body.capabilityProfile).toBe(
			"task-supervisor",
		);
	});
	test("arbitrary capabilities are rejected before HTTP", async () => {
		await expect(
			run([
				"set",
				"project",
				"--image",
				image,
				"--capability-profile",
				"SYS_ADMIN",
				"--confirm",
				"project",
			]),
		).rejects.toThrow();
		expect(mocks.put).not.toHaveBeenCalled();
	});
	test("wrong target confirmation cannot mutate", async () => {
		await expect(
			run(["set", "project", "--image", image, "--confirm", "other"]),
		).rejects.toThrow("exact project");
		expect(mocks.put).not.toHaveBeenCalled();
	});
	test("delete explicitly disables only the requested project", async () => {
		await run(["delete", "project", "--confirm", "project"]);
		expect(mocks.remove).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy",
			{
				params: { path: { projectId: "project" } },
				body: { projectId: "project", confirmation: "DELETE" },
			},
		);
	});
	test("delete without target confirmation is refused", async () => {
		await expect(run(["delete", "project"])).rejects.toThrow();
		expect(mocks.remove).not.toHaveBeenCalled();
	});
	test("set-ttl sends the confirmed approved TTL for exactly the requested project", async () => {
		await run([
			"set-ttl",
			"project",
			"--ttl-seconds",
			"1800",
			"--confirm",
			"project",
		]);
		expect(mocks.put).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-policy/execution-limits",
			{
				params: { path: { projectId: "project" } },
				body: { ttlSeconds: 1800, confirmation: "project" },
			},
		);
	});
	test.each(["0", "3601", "86400", "1.5", "-1", "10m", ""])(
		"set-ttl rejects %j before HTTP",
		async (value) => {
			await expect(
				run([
					"set-ttl",
					"project",
					"--ttl-seconds",
					value,
					"--confirm",
					"project",
				]),
			).rejects.toThrow();
			expect(mocks.put).not.toHaveBeenCalled();
		},
	);
	test("set-ttl requires the TTL and target confirmation", async () => {
		await expect(
			run(["set-ttl", "project", "--confirm", "project"]),
		).rejects.toThrow();
		await expect(
			run([
				"set-ttl",
				"project",
				"--ttl-seconds",
				"1800",
				"--confirm",
				"other",
			]),
		).rejects.toThrow("exact project");
		expect(mocks.put).not.toHaveBeenCalled();
	});
	test("set-machine-type sends the confirmed approved type for exactly the requested project", async () => {
		await run([
			"set-machine-type",
			"project",
			"--machine-type",
			"default",
			"--confirm",
			"project",
		]);
		expect(mocks.put).toHaveBeenCalledExactlyOnceWith(
			"/projects/{projectId}/sandbox-policy/execution-limits",
			{
				params: { path: { projectId: "project" } },
				body: { machineType: "default", confirmation: "project" },
			},
		);
	});
	test.each([
		["--machine-type", "large", "--confirm", "project"],
		["--machine-type", "xlarge", "--confirm", "project"],
		["--machine-type", "", "--confirm", "project"],
		["--confirm", "project"],
		["--machine-type", "default"],
		["--machine-type", "default", "--confirm", "other"],
	])("set-machine-type rejects %j %j %j %j before HTTP", async (...args) => {
		await expect(
			run(["set-machine-type", "project", ...args]),
		).rejects.toThrow();
		expect(mocks.put).not.toHaveBeenCalled();
	});
	test("mutation errors are not automatically replayed or dumped", async () => {
		mocks.put.mockResolvedValue({
			error: { message: "reflected-sensitive-value" },
			response: new Response(null, { status: 503 }),
		});
		await expect(
			run(["set", "project", "--image", image, "--confirm", "project"]),
		).rejects.toThrow("Could not set sandbox policy");
		expect(mocks.put).toHaveBeenCalledOnce();
		expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(
			"reflected-sensitive-value",
		);
	});
}

describe("project sandbox policy CLI", policyCliTests);
