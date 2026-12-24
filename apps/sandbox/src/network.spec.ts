import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";

import type * as Network from "./network.js";

interface FakeContainer {
	running: boolean;
	labels: Record<string, string>;
	networks: Record<string, string>;
	answers: boolean;
}

const { containers, core, warn, docker } = vi.hoisted(() => {
	vi.stubEnv("SANDBOX_EGRESS_NAME", "egress");
	const fakes = new Map<string, FakeContainer>();
	const control = {
		/** Changes the service still makes before it stops. */
		stepsLeft: Infinity,
		/** Whether a proxy started from here on answers. */
		answers: true,
	};
	const change = (apply: () => void) => {
		if (control.stepsLeft === 0) {
			return Promise.reject(new Error("service stopped"));
		}
		control.stepsLeft--;
		apply();
		return Promise.resolve();
	};
	return {
		containers: fakes,
		docker: control,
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
			connectNetwork: vi.fn((network: string, name: string, ip?: string) =>
				change(() => {
					const container = fakes.get(name);
					if (container) {
						container.networks[network] ??= ip ?? "172.20.0.2";
					}
				}),
			),
			disconnectNetwork: vi.fn((network: string, name: string) =>
				change(() => {
					delete fakes.get(name)?.networks[network];
				}),
			),
			getContainerIpOnNetwork: vi.fn((name: string, network: string) =>
				Promise.resolve(fakes.get(name)?.networks[network] ?? null),
			),
			removeContainer: vi.fn((name: string) =>
				change(() => {
					fakes.delete(name);
				}),
			),
			renameContainer: vi.fn((from: string, to: string) =>
				change(() => {
					fakes.set(to, fakes.get(from)!);
					fakes.delete(from);
				}),
			),
			runEgressProxy: vi.fn(
				(options: {
					name: string;
					allow?: string;
					aiUrl?: string;
					labels?: Record<string, string>;
				}) =>
					change(() => {
						fakes.set(options.name, {
							running: true,
							labels: options.labels ?? {},
							networks: { bridge: "172.17.0.9" },
							answers: control.answers,
						});
					}),
			),
			startContainer: vi.fn((name: string) =>
				change(() => {
					fakes.get(name)!.running = true;
				}),
			),
			waitForEgressProxy: vi.fn((name: string) =>
				fakes.get(name)?.answers
					? Promise.resolve()
					: Promise.reject(new Error(`${name} does not answer`)),
			),
		},
	};
});
vi.mock("@meetploy/sandbox-core", () => core);
vi.mock("@meetploy/logger", () => ({ logger: { info: vi.fn(), warn } }));

let ensureEgressProxy: typeof Network.ensureEgressProxy;
let ensureSandboxNetwork: typeof Network.ensureSandboxNetwork;

/** What a new service process starts with: no memory of the last one. */
async function restartService() {
	docker.stepsLeft = Infinity;
	vi.resetModules();
	({ ensureEgressProxy, ensureSandboxNetwork } = await import("./network.js"));
}

beforeEach(async () => {
	containers.clear();
	docker.answers = true;
	vi.clearAllMocks();
	await restartService();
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
			answers: true,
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
		answers: true,
	};
	containers.set("egress", old);
	core.runEgressProxy.mockRejectedValueOnce(new Error("no image"));
	await expect(ensureEgressProxy()).rejects.toThrow("no image");
	expect(containers.get("egress")).toBe(old);
	expect(old.networks).toEqual({ "net-a": "172.20.0.2" });
});

describe.each([
	["egress", false],
	["egress-build", true],
])("%s", (name, build) => {
	const networks = {
		"net-a": "172.20.0.2",
		"net-b": "172.21.0.7",
		"net-c": "172.22.0.3",
	};
	const runOldProxy = () =>
		containers.set(name, {
			running: true,
			labels: {},
			networks: { bridge: "172.17.0.2", ...networks },
			answers: true,
		});

	/** Stop the service after each change it makes, then hand over to `next`. */
	async function stopAtEachStep(
		prepare: () => void,
		next: (step: number) => Promise<void>,
	): Promise<number> {
		for (let step = 0; ; step++) {
			containers.clear();
			docker.answers = true;
			prepare();
			await restartService();
			docker.stepsLeft = step;
			const stopped = await ensureEgressProxy(build).then(
				() => false,
				() => true,
			);
			if (!stopped) {
				return step;
			}
			await restartService();
			await next(step);
		}
	}

	test("the next start completes a replacement stopped at any step", async () => {
		const steps = await stopAtEachStep(runOldProxy, async (step) => {
			await ensureEgressProxy(build);
			expect([...containers.keys()], `step ${step}`).toEqual([name]);
			expect(containers.get(name)?.networks, `step ${step}`).toEqual({
				bridge: "172.17.0.9",
				...networks,
			});
		});
		expect(steps).toBeGreaterThan(Object.keys(networks).length * 2);
		expect(warn).not.toHaveBeenCalled();
	});

	test("a failing start after a stop at any step keeps a working proxy on every network", async () => {
		await stopAtEachStep(runOldProxy, async (step) => {
			docker.answers = false;
			await ensureEgressProxy(build).catch(() => undefined);
			expect([...containers.keys()], `step ${step}`).toEqual([name]);
			expect(containers.get(name), `step ${step}`).toMatchObject({
				answers: true,
				networks,
			});
		});
	});

	test("a second stop at any step is completed as well", async () => {
		await stopAtEachStep(runOldProxy, async (step) => {
			const held = structuredClone([...containers]);
			for (let second = 0; ; second++) {
				containers.clear();
				for (const [key, container] of structuredClone(held)) {
					containers.set(key, container);
				}
				await restartService();
				docker.stepsLeft = second;
				const stopped = await ensureEgressProxy(build).then(
					() => false,
					() => true,
				);
				await restartService();
				await ensureEgressProxy(build);
				const at = `steps ${step} and ${second}`;
				expect([...containers.keys()], at).toEqual([name]);
				expect(containers.get(name)?.networks, at).toMatchObject(networks);
				if (!stopped) {
					return;
				}
			}
		});
		expect(warn).not.toHaveBeenCalled();
	});

	test("a first install stopped at any step is completed", async () => {
		const steps = await stopAtEachStep(
			() => undefined,
			async (step) => {
				await ensureEgressProxy(build);
				expect([...containers.keys()], `step ${step}`).toEqual([name]);
			},
		);
		expect(steps).toBeGreaterThan(1);
	});

	test("a proxy that does not answer never replaces a working one", async () => {
		runOldProxy();
		const old = containers.get(name);
		docker.answers = false;
		await expect(ensureEgressProxy(build)).rejects.toThrow("does not answer");
		await expect(ensureEgressProxy(build)).rejects.toThrow("does not answer");
		expect([...containers]).toEqual([[name, old]]);
		expect(old?.networks).toEqual({ bridge: "172.17.0.2", ...networks });
		expect(core.disconnectNetwork).not.toHaveBeenCalled();
	});

	test("a first install that does not answer fails every launch", async () => {
		docker.answers = false;
		await expect(ensureEgressProxy(build)).rejects.toThrow("does not answer");
		await expect(ensureEgressProxy(build)).rejects.toThrow("does not answer");
		expect(containers.size).toBe(0);
	});

	test("a current proxy that does not answer is replaced at the next start", async () => {
		await ensureEgressProxy(build);
		containers.get(name)!.answers = false;
		await restartService();
		await ensureEgressProxy(build);
		expect([...containers.keys()]).toEqual([name]);
		expect(containers.get(name)?.answers).toBe(true);
	});
});

test("warns when the address could not be kept", async () => {
	containers.set("egress", {
		running: true,
		labels: {},
		networks: { "net-a": "172.20.0.5" },
		answers: true,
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
