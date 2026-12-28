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
	test.each([1, 1800, 3600, 3601, 9120, 10800])(
		"set-ttl sends the confirmed approved TTL %i for exactly the requested project",
		async (ttlSeconds) => {
			await run([
				"set-ttl",
				"project",
				"--ttl-seconds",
				String(ttlSeconds),
				"--confirm",
				"project",
			]);
			expect(mocks.put).toHaveBeenCalledExactlyOnceWith(
				"/projects/{projectId}/sandbox-policy/execution-limits",
				{
					params: { path: { projectId: "project" } },
					body: { ttlSeconds, confirmation: "project" },
				},
			);
		},
	);
	test("set-ttl help and errors name the default and the bound", async () => {
		const setTtl = createSandboxPolicyCommand()
			.commands.find((command) => command.name() === "set-ttl")!
			.exitOverride()
			.configureOutput({ writeErr: () => {} });
		expect(setTtl.helpInformation().replace(/\s+/g, " ")).toContain(
			"(default 600, at most 10800)",
		);
		await expect(
			setTtl.parseAsync(
				["project", "--ttl-seconds", "10801", "--confirm", "project"],
				{ from: "user" },
			),
		).rejects.toThrow("from 1 to 10800");
	});
	test.each(["0", "10801", "86400", "1.5", "-1", "10m", ""])(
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
