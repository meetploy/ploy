import { afterAll, expect, test, vi } from "vitest";

import { ensureSandboxNetwork } from "./network.js";

const { proxy, networks } = vi.hoisted(() => {
	vi.stubEnv("SANDBOX_EGRESS_ALLOW", "internal:4003");
	vi.stubEnv("SANDBOX_AI_URL", "http://internal:4003/ai");
	return { proxy: vi.fn(), networks: vi.fn() };
});
vi.mock("@meetploy/sandbox-core", () => ({
	containerState: vi.fn().mockResolvedValue("missing"),
	createInternalNetwork: networks,
	connectNetwork: vi.fn(),
	getContainerIpOnNetwork: vi.fn().mockResolvedValue("172.20.0.2"),
	resumeEgressProxy: vi.fn(),
	runEgressProxy: proxy,
}));
vi.mock("@meetploy/logger", () => ({ logger: { info: vi.fn() } }));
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
	expect(proxy.mock.calls[0][0]).toMatchObject({ allow: "", aiUrl: "" });
	expect(proxy.mock.calls[2][0]).toMatchObject({
		allow: "internal:4003",
		aiUrl: "http://internal:4003/ai",
	});
	expect(proxy.mock.calls[0][0].name).not.toBe(proxy.mock.calls[2][0].name);
});
