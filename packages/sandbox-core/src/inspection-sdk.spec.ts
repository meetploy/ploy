import { runInNewContext } from "node:vm";

import { Hono } from "hono";
import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";

import { createSandboxToken, SANDBOX_RUNTIME_CODE } from "@meetploy/shared";

import { SandboxManager, type SandboxRecord } from "./manager.js";
import { createSandboxRoutes } from "./routes.js";

import type { SandboxRuntime, SandboxInspectionState } from "./runtime.js";
import type { SandboxNamespace, SandboxScope } from "@meetploy/shared";

const scope: SandboxScope = {
	organizationId: "org",
	projectId: "project",
	deploymentId: "deployment",
	bindingName: "Sandbox",
	externalId: "task",
};
const record = (patch: Partial<SandboxRecord> = {}): SandboxRecord => ({
	id: "record",
	externalId: "task",
	containerId: "handle",
	status: "stopped",
	volumeName: "volume",
	image: "image",
	lastActiveAt: new Date(0),
	...patch,
});
const initialize = runInNewContext(
	SANDBOX_RUNTIME_CODE.replace(
		"export function initializeSandbox",
		"function initializeSandbox",
	) + "\ninitializeSandbox",
	{ Response },
) as (
	binding: string,
	service: { fetch: (url: string, init: RequestInit) => Promise<Response> },
	url: string,
	scope: SandboxScope,
	token: string,
) => SandboxNamespace;
beforeEach(() => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"inspection-sdk-fixture-secret-longer-than-32-chars",
	);
	vi.stubEnv("SANDBOX_AUTH_TOKEN", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
});
function sdkInspectionIntegrationCases() {
	test.each([
		{
			name: "fresh DB missing",
			record: null,
			state: "unknown",
			expected: "missing",
			reservation: "none",
			knownStopped: false,
		},
		{
			name: "destroyed DB tombstone",
			record: record({ status: "destroyed" }),
			state: "running",
			expected: "destroyed",
			reservation: "destroyed",
			knownStopped: false,
		},
		{
			name: "pending null handle",
			record: record({ containerId: null }),
			state: "running",
			expected: "unknown",
			reservation: "pending",
			knownStopped: false,
		},
		{
			name: "authoritative archived",
			record: record(),
			state: "stopped",
			expected: "stopped",
			reservation: "allocated",
			knownStopped: true,
		},
		{
			name: "known handle returns404",
			record: record(),
			state: "missing",
			expected: "missing",
			reservation: "allocated",
			knownStopped: false,
		},
		{
			name: "transitioning provider",
			record: record(),
			state: "transitioning",
			expected: "transitioning",
			reservation: "allocated",
			knownStopped: false,
		},
	])(
		"injected SDK +signed route +core remain non-waking: $name",
		async (item) => {
			const runtime: SandboxRuntime = {
				name: "fixture",
				workdir: "/sandbox",
				procDir: "/proc",
				secretEnvFile: "/secret",
				isAvailable: vi.fn(async () => true),
				launch: vi.fn(async () => "new"),
				state: vi.fn(async () => "running" as const),
				inspectState: vi.fn(async () => item.state as SandboxInspectionState),
				startedAt: vi.fn(async () => new Date(0)),
				exec: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
				execStream: vi.fn(),
				execDetached: vi.fn(async () => {}),
				writeFile: vi.fn(async () => {}),
				stop: vi.fn(async () => {}),
				destroy: vi.fn(async () => {}),
			};
			const store = {
				find: vi.fn(async () => item.record),
				create: vi.fn(),
				update: vi.fn(),
				touch: vi.fn(async () => {}),
			};
			const prepareLaunch = vi.fn(async () => ({ env: {} }));
			const manager = new SandboxManager({
				store,
				runtime,
				prepareLaunch,
				maxContainerAgeMs: 1,
			});
			const ensureRunning = vi.spyOn(manager, "ensureRunning");
			const authorizeScope = vi.fn(async () => true);
			const app = new Hono();
			app.route(
				"/v1/sandboxes",
				createSandboxRoutes(manager, { authorizeScope }),
			);
			const fetch = vi.fn(
				async (url: string, init: RequestInit) => await app.request(url, init),
			);
			const token = await createSandboxToken("org", "project", "deployment");
			const namespace = initialize(
				"Sandbox",
				{ fetch },
				"https://sandbox.test",
				scope,
				token,
			);
			expect(namespace.capabilities?.readOnlyInspection).toBe(true);
			const client = namespace.get("task");
			expect(client.capabilities?.readOnlyInspection).toBe(true);
			expect(fetch).not.toHaveBeenCalled();
			expect(
				await client.inspect({
					processId: "task-process",
					markerPath: "/sandbox/ready",
				}),
			).toMatchObject({
				state: item.expected,
				reservation: item.reservation,
				knownStopped: item.knownStopped,
				process: null,
				markerPresent: null,
			});
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(authorizeScope).toHaveBeenCalledWith(scope);
			expect(ensureRunning).not.toHaveBeenCalled();
			expect(runtime.exec).not.toHaveBeenCalled();
			expect(runtime.launch).not.toHaveBeenCalled();
			expect(runtime.execDetached).not.toHaveBeenCalled();
			expect(runtime.writeFile).not.toHaveBeenCalled();
			expect(runtime.startedAt).not.toHaveBeenCalled();
			expect(prepareLaunch).not.toHaveBeenCalled();
			expect(store.create).not.toHaveBeenCalled();
			expect(store.update).not.toHaveBeenCalled();
			expect(store.touch).not.toHaveBeenCalled();
			if (item.reservation !== "allocated") {
				expect(runtime.inspectState).not.toHaveBeenCalled();
				expect(runtime.state).not.toHaveBeenCalled();
			}
		},
	);
}
describe(
	"non-waking inspection through the injected customer SDK",
	sdkInspectionIntegrationCases,
);
