import { afterAll, beforeEach, expect, test, vi } from "vitest";

import { ensureEgressProxy, ensureSandboxNetwork } from "./network.js";

interface FakeContainer {
	running: boolean;
	labels: Record<string, string>;
	networks: Record<string, string>;
}

const { containers, core, warn } = vi.hoisted(() => {
	vi.stubEnv("SANDBOX_EGRESS_NAME", "egress");
	const fakes = new Map<string, FakeContainer>();
	return {
		containers: fakes,
		warn: vi.fn(),
		core: {
			containerState: vi.fn((name: string) => {
				const container = fakes.get(name);
				return Promise.resolve(
					!container ? "missing" : container.running ? "running" : "exited",
				);
			}),
			containerLabel: vi.fn((name: string, label: string) =>
				Promise.resolve(fakes.get(name)?.labels[label] ?? null),
			),
			containerNetworks: vi.fn((name: string) =>
				Promise.resolve({ ...fakes.get(name)?.networks }),
			),
			createInternalNetwork: vi.fn().mockResolvedValue(undefined),
			connectNetwork: vi.fn((network: string, name: string, ip?: string) => {
				const container = fakes.get(name);
				if (container) {
					container.networks[network] ??= ip ?? "172.20.0.2";
				}
				return Promise.resolve();
			}),
			disconnectNetwork: vi.fn((network: string, name: string) => {
				delete fakes.get(name)?.networks[network];
				return Promise.resolve();
			}),
			getContainerIpOnNetwork: vi.fn((name: string, network: string) =>
				Promise.resolve(fakes.get(name)?.networks[network] ?? null),
			),
			removeContainer: vi.fn((name: string) => {
				fakes.delete(name);
				return Promise.resolve();
			}),
			renameContainer: vi.fn((from: string, to: string) => {
				fakes.set(to, fakes.get(from)!);
				fakes.delete(from);
				return Promise.resolve();
			}),
			runEgressProxy: vi.fn(
				(options: {
					name: string;
					allow?: string;
					aiUrl?: string;
					labels?: Record<string, string>;
				}) => {
					fakes.set(options.name, {
						running: true,
						labels: options.labels ?? {},
						networks: { bridge: "172.17.0.9" },
					});
					return Promise.resolve("id");
				},
			),
			startContainer: vi.fn((name: string) => {
				fakes.get(name)!.running = true;
				return Promise.resolve();
			}),
		},
	};
});
vi.mock("@meetploy/sandbox-core", () => core);
vi.mock("@meetploy/logger", () => ({ logger: { info: vi.fn(), warn } }));

beforeEach(() => {
	containers.clear();
	vi.clearAllMocks();
	vi.stubEnv("SANDBOX_EGRESS_ALLOW", "internal:4003");
	vi.stubEnv("SANDBOX_AI_URL", "http://internal:4003/ai");
});
afterAll(() => vi.unstubAllEnvs());

test("build branches use separate networks and a proxy without private or AI exceptions", async () => {
	const scope = {
		organizationId: "org",
		projectId: "project",
		bindingName: "__ploy_build",
	};
	const first = await ensureSandboxNetwork({
		...scope,
		externalId: "ploy-build:project:one",
	});
	const second = await ensureSandboxNetwork({
		...scope,
		externalId: "ploy-build:project:two",
	});
	const customer = await ensureSandboxNetwork({
		...scope,
		externalId: "customer",
	});
	expect(first.network).not.toBe(second.network);
	expect(first.network).not.toBe(customer.network);
	expect(core.runEgressProxy.mock.calls.map(([options]) => options)).toEqual([
		expect.objectContaining({ allow: "", aiUrl: "" }),
		expect.objectContaining({
			allow: "internal:4003",
			aiUrl: "http://internal:4003/ai",
		}),
	]);
	expect([...containers.keys()]).toEqual(["egress-build", "egress"]);
});

test.each([
	["egress", false],
	["egress-build", true],
])(
	"replaces a running %s that has other content and keeps its addresses",
	async (name, build) => {
		containers.set(name, {
			running: true,
			labels: {},
			networks: {
				bridge: "172.17.0.2",
				"net-a": "172.20.0.2",
				"net-b": "172.21.0.7",
			},
		});
		await ensureEgressProxy(build);
		expect([...containers.keys()]).toEqual([name]);
		expect(containers.get(name)?.networks).toEqual({
			bridge: "172.17.0.9",
			"net-a": "172.20.0.2",
			"net-b": "172.21.0.7",
		});
		expect(warn).not.toHaveBeenCalled();
	},
);

test("leaves a current proxy alone and starts it when it has exited", async () => {
	await ensureEgressProxy();
	await ensureEgressProxy();
	expect(core.runEgressProxy).toHaveBeenCalledTimes(1);
	containers.get("egress")!.running = false;
	await ensureEgressProxy();
	expect(core.startContainer).toHaveBeenCalledWith("egress");
	expect(core.runEgressProxy).toHaveBeenCalledTimes(1);
});

test("replaces an exited proxy that no longer starts", async () => {
	await ensureEgressProxy();
	containers.get("egress")!.running = false;
	core.startContainer.mockRejectedValueOnce(new Error("address in use"));
	await ensureEgressProxy();
	expect(core.runEgressProxy).toHaveBeenCalledTimes(2);
	expect(containers.get("egress")?.running).toBe(true);
});

test.each([
	["SANDBOX_AI_URL", "http://internal:4003/base/ai"],
	["SANDBOX_EGRESS_ALLOW", "example.com:443"],
])("replaces the proxy when %s changes", async (key, value) => {
	await ensureEgressProxy();
	vi.stubEnv(key, value);
	await ensureEgressProxy();
	expect(core.runEgressProxy).toHaveBeenCalledTimes(2);
});

test("keeps the old proxy when the new one cannot start", async () => {
	const old = {
		running: true,
		labels: {},
		networks: { "net-a": "172.20.0.2" },
	};
	containers.set("egress", old);
	core.runEgressProxy.mockRejectedValueOnce(new Error("no image"));
	await expect(ensureEgressProxy()).rejects.toThrow("no image");
	expect(containers.get("egress")).toBe(old);
	expect(old.networks).toEqual({ "net-a": "172.20.0.2" });
});

test("finishes an interrupted replacement", async () => {
	containers.set("egress", {
		running: true,
		labels: {},
		networks: { "net-b": "172.21.0.2" },
	});
	containers.set("egress-next", {
		running: true,
		labels: {},
		networks: { "net-a": "172.20.0.2" },
	});
	await ensureEgressProxy();
	expect([...containers.keys()]).toEqual(["egress"]);
	expect(containers.get("egress")?.networks).toMatchObject({
		"net-a": "172.20.0.2",
		"net-b": "172.21.0.2",
	});
});

test("warns when the address could not be kept", async () => {
	containers.set("egress", {
		running: true,
		labels: {},
		networks: { "net-a": "172.20.0.5" },
	});
	core.connectNetwork.mockImplementationOnce((network, name) => {
		containers.get(name)!.networks[network] = "172.20.0.2";
		return Promise.resolve();
	});
	await ensureEgressProxy();
	expect(warn).toHaveBeenCalledWith(
		expect.stringContaining("changed address"),
		{
			network: "net-a",
			previousIp: "172.20.0.5",
			ip: "172.20.0.2",
		},
	);
});

test("concurrent launches start one proxy", async () => {
	await Promise.all([ensureEgressProxy(), ensureEgressProxy()]);
	expect(core.runEgressProxy).toHaveBeenCalledTimes(1);
});
