import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, test, vi } from "vitest";

import { SANDBOX_RUNTIME_CODE } from "./sandbox-runtime.js";

import type {
	SandboxClient,
	SandboxGetOptions,
	SandboxNamespace,
} from "./sandbox-types.js";

interface Service {
	fetch: (url: string, init: RequestInit) => Promise<Response>;
}
const initialize = runInNewContext(
	`${SANDBOX_RUNTIME_CODE.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
	{ Response, AbortSignal },
) as (
	binding: string,
	service: Service,
	url: string,
	scope: {
		organizationId: string;
		projectId: string;
		capabilities?: { launchTtlSeconds?: boolean; launchMachineType?: boolean };
	},
) => SandboxNamespace;
afterEach(() => vi.unstubAllGlobals());

function sdkTests() {
	test.each([false, true])(
		"preserves stable id and unknown state for session=%s",
		async (session) => {
			const fetch = vi.fn(async (url: string, _init: RequestInit) =>
				url.endsWith("/sessions")
					? Response.json({ sessionId: "session" })
					: Response.json({
							id: "launch-1",
							status: "unknown",
							pid: null,
							exitCode: null,
							command: "agent",
							startedAt: "2026-01-01T00:00:00.000Z",
						}),
			);
			const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
				organizationId: "org",
				projectId: "project",
			}).get("task");
			const target = session ? await client.createSession() : client;
			expect(
				await target.startProcess("agent", {
					processId: "launch-1",
					cwd: "/sandbox",
					env: { TASK: "one" },
				}),
			).toMatchObject({ id: "launch-1", status: "unknown" });
			const [url, init] = fetch.mock.calls.at(-1)!;
			expect(url).toBe(
				"https://sandbox.test/v1/sandboxes/task/processes/start",
			);
			expect(JSON.parse(String(init.body))).toEqual({
				scope: {
					organizationId: "org",
					projectId: "project",
					bindingName: "Sandbox",
					externalId: "task",
				},
				command: "agent",
				options: {
					processId: "launch-1",
					cwd: "/sandbox",
					env: { TASK: "one" },
				},
				...(session ? { sessionId: "session" } : {}),
			});
		},
	);
	test("does not retry ambiguous starts or replace the caller id on HTTP errors", async () => {
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ code: "process_uncertain" }, { status: 503 }),
		);
		const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		}).get("task");
		await expect(
			client.startProcess("agent", { processId: "launch-1" }),
		).rejects.toThrow("503");
		expect(fetch).toHaveBeenCalledOnce();
	});
	const failing = (body: string) =>
		initialize(
			"Sandbox",
			{ fetch: async () => new Response(body, { status: 500 }) },
			"https://sandbox.test",
			{ organizationId: "org", projectId: "project" },
		).get("task");
	test("a failure's code is a field of the error and its text stays as it was", async () => {
		const body = JSON.stringify({
			error: "Sandbox exec failed",
			code: "sandbox_initialization_failed",
			requestId: "request",
		});
		await expect(failing(body).exec("agent")).rejects.toMatchObject({
			code: "sandbox_initialization_failed",
			message: `Sandbox exec failed (status 500): ${body}`,
		});
	});
	test.each([
		["no code", JSON.stringify({ error: "Sandbox exec failed" })],
		["a code that is no text", JSON.stringify({ code: 7 })],
		["JSON without fields", "null"],
		["a gateway page", "<html>Bad gateway</html>"],
		["no body", ""],
	])("a failure with %s has no code field", async (_name, body) => {
		const error: unknown = await failing(body)
			.exec("agent")
			.catch((cause: unknown) => cause);
		expect(error).not.toHaveProperty("code");
		expect(error).toHaveProperty(
			"message",
			`Sandbox exec failed (status 500): ${body || "no body"}`,
		);
	});
	test("advertises frozen namespace and client inspection without contacting the provider", () => {
		const fetch = vi.fn();
		const namespace = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		});
		expect(namespace.capabilities?.readOnlyInspection).toBe(true);
		expect(Object.isFrozen(namespace.capabilities)).toBe(true);
		const client = namespace.get("task");
		expect(client.capabilities?.readOnlyInspection).toBe(true);
		expect(Object.isFrozen(client.capabilities)).toBe(true);
		expect(
			Reflect.set(namespace.capabilities!, "readOnlyInspection", false),
		).toBe(false);
		expect(
			Reflect.set(client, "capabilities", { readOnlyInspection: false }),
		).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});
	test("inspect forwards only fixed read-only options with the bound scope", async () => {
		const inspection = {
			state: "stopped",
			knownStopped: true,
			reservation: "allocated",
			process: null,
			markerPresent: null,
		};
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json(inspection),
		);
		const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		}).get("task");
		const untrusted = {
			processId: "task-process",
			markerPath: "/sandbox/ready",
			scope: { projectId: "other" },
			command: "wake",
			launch: {
				capabilityProfile: "task-supervisor",
				envVars: { SECRET: "not-forwarded" },
			},
		};
		expect(await client.inspect(untrusted)).toEqual(inspection);
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://sandbox.test/v1/sandboxes/task/inspect");
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body))).toEqual({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "task",
			},
			processId: "task-process",
			markerPath: "/sandbox/ready",
		});
		expect(String(init.body)).not.toContain("not-forwarded");
	});
	test("inspect never falls back to waking getters or retries a provider failure", async () => {
		const fetch = vi.fn(async () =>
			Response.json({ error: "Unavailable" }, { status: 503 }),
		);
		const client = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		}).get("task");
		await expect(client.inspect()).rejects.toThrow("503");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	test("canStart asks once, for the project and not for a sandbox", async () => {
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ canStart: false, reason: "start_limit" }),
		);
		const namespace = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		});
		expect(await namespace.canStart!()).toEqual({
			canStart: false,
			reason: "start_limit",
		});
		expect(fetch).toHaveBeenCalledOnce();
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://sandbox.test/v1/sandboxes/can-start");
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body))).toEqual({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "",
			},
		});
	});
	test.each([401, 500, 503])(
		"canStart rejects without a code on status %s",
		async (status) => {
			const namespace = initialize(
				"Sandbox",
				{ fetch: async () => new Response("refused", { status }) },
				"https://sandbox.test",
				{ organizationId: "org", projectId: "project" },
			);
			const error: unknown = await namespace.canStart!().catch(
				(reason: unknown) => reason,
			);
			expect(error).toHaveProperty(
				"message",
				`Sandbox can-start failed (status ${String(status)}): refused`,
			);
			expect(error).not.toHaveProperty("code");
		},
	);
	test.each(["headers", "body"])(
		"canStart gives up in under 2 s when the service hangs before its %s",
		async (part) => {
			const fetch = async (_url: string, init: RequestInit) => {
				const hangs = new Promise<never>((_resolve, reject) => {
					init.signal!.addEventListener("abort", () =>
						reject(init.signal!.reason as Error),
					);
				});
				return part === "headers"
					? await hangs
					: ({ ok: true, json: () => hangs } as unknown as Response);
			};
			const namespace = initialize(
				"Sandbox",
				{ fetch },
				"https://sandbox.test",
				{ organizationId: "org", projectId: "project" },
			);
			const startedAt = performance.now();
			await expect(namespace.canStart!()).rejects.toMatchObject({
				code: "timeout",
			});
			expect(performance.now() - startedAt).toBeLessThan(1950);
		},
	);
	/** The question with the given service; an older binding has no such method. */
	const askRecord = (service: Service, options?: SandboxGetOptions) => {
		const client = initialize("Sandbox", service, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
			capabilities: { launchTtlSeconds: true },
		}).get("task", options) as SandboxClient & {
			resourceRecord: () => Promise<unknown>;
		};
		return client.resourceRecord();
	};
	test("resourceRecord sends the scope only, never launch options", async () => {
		const record = { memoryBytes: 1024, peakMemoryBytes: null };
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json(record),
		);
		expect(await askRecord({ fetch }, { ttlSeconds: 120 })).toEqual(record);
		expect(fetch).toHaveBeenCalledOnce();
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://sandbox.test/v1/sandboxes/task/resource-record");
		expect(init.method).toBe("POST");
		expect(JSON.parse(String(init.body))).toEqual({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "task",
			},
		});
	});
	test.each([
		[401, undefined],
		[404, "unsupported"],
		[500, undefined],
		[503, undefined],
	])(
		"resourceRecord rejects on status %s with code %s",
		async (status, code) => {
			const error: unknown = await askRecord({
				fetch: async () => new Response("refused", { status }),
			}).catch((reason: unknown) => reason);
			expect(error).toHaveProperty(
				"message",
				`Sandbox resource-record failed (status ${String(status)}): refused`,
			);
			expect((error as { code?: string }).code).toBe(code);
		},
	);
	test("resourceRecord passes on a failed connection as it came", async () => {
		const lost = new Error("connection lost");
		await expect(askRecord({ fetch: () => Promise.reject(lost) })).rejects.toBe(
			lost,
		);
	});
	test("resourceRecord gives up after 5 s when the service hangs before or in its answer", async () => {
		const service = (part: "headers" | "body" | "error body"): Service => ({
			fetch: async (_url, init) => {
				const hangs = new Promise<never>((_resolve, reject) => {
					init.signal!.addEventListener("abort", () =>
						reject(init.signal!.reason as Error),
					);
				});
				return part === "headers"
					? await hangs
					: ({
							ok: part === "body",
							status: part === "body" ? 200 : 404,
							json: () => hangs,
							text: () => hangs,
						} as unknown as Response);
			},
		});
		await Promise.all(
			(["headers", "body", "error body"] as const).map(async (part) => {
				const startedAt = performance.now();
				await expect(askRecord(service(part))).rejects.toMatchObject({
					code: "timeout",
					message: "Sandbox resource-record failed: no answer within 5000 ms",
				});
				const ms = performance.now() - startedAt;
				expect(ms).toBeGreaterThan(4900);
				expect(ms).toBeLessThan(5900);
			}),
		);
	});
	const askStop = async (
		service: Service,
		stop: { run: string } = { run: "run-1" },
	) =>
		await (
			initialize("Sandbox", service, "https://sandbox.test/", {
				organizationId: "org",
				projectId: "project",
				capabilities: { launchTtlSeconds: true },
			}).get("task", { ttlSeconds: 120 }) as SandboxClient & {
				stop: NonNullable<SandboxClient["stop"]>;
			}
		).stop(stop);
	test("stop sends the run on a route of its own, never launch options", async () => {
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ outcome: "accepted" }),
		);
		expect(await askStop({ fetch })).toEqual({ outcome: "accepted" });
		expect(fetch).toHaveBeenCalledOnce();
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://sandbox.test/v1/sandboxes/task/stop-run");
		expect(JSON.parse(String(init.body))).toEqual({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "task",
			},
			run: "run-1",
		});
	});
	test("stop without a run asks nobody", async () => {
		const fetch = vi.fn(async () => Response.json({}));
		for (const options of [null, {}, { run: "" }, { run: 1 }]) {
			await expect(
				askStop({ fetch }, options as unknown as { run: string }),
			).rejects.toThrow(
				"Sandbox stop needs the run that inspect({ run: true }) returned",
			);
		}
		expect(fetch).not.toHaveBeenCalled();
	});
	test("a clear no rejects, and only an older service is unsupported", async () => {
		for (const [status, code] of [
			[400, undefined],
			[401, undefined],
			[404, "unsupported"],
		] as const) {
			const error: unknown = await askStop({
				fetch: async () => new Response("private text", { status }),
			}).catch((reason: unknown) => reason);
			expect(error).toHaveProperty(
				"message",
				`Sandbox stop failed (status ${String(status)})`,
			);
			expect((error as { code?: string }).code).toBe(code);
		}
	});
	test("no clear answer is unclear, never an error", async () => {
		for (const fetch of [
			() => Promise.reject(new Error("connection lost")),
			async () => new Response("no", { status: 500 }),
			async () => new Response("no", { status: 503 }),
			async () => new Response("cut off {", { status: 200 }),
		]) {
			expect(await askStop({ fetch })).toEqual({ outcome: "unclear" });
		}
	});
	test("a service that hangs is unclear after 30 s", async () => {
		const asked: number[] = [];
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => {
				asked.push(ms);
				return AbortSignal.abort();
			});
		try {
			const fetch: Service["fetch"] = async (_url, init) => {
				init.signal!.throwIfAborted();
				return Response.json({ outcome: "accepted" });
			};
			expect(await askStop({ fetch })).toEqual({ outcome: "unclear" });
			expect(asked).toEqual([30_000]);
		} finally {
			timeout.mockRestore();
		}
	});
	test("inspect asks for the run only when told to", async () => {
		const bodies: Record<string, unknown>[] = [];
		const client = initialize(
			"Sandbox",
			{
				fetch: async (_url, init) => {
					bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
					return Response.json({});
				},
			},
			"https://sandbox.test/",
			{ organizationId: "org", projectId: "project" },
		).get("task");
		await client.inspect();
		await client.inspect({ run: true });
		expect(bodies.map((body) => body.run)).toEqual([undefined, true]);
		expect(bodies[0]).not.toHaveProperty("run");
	});
	test("deletionState sends the scope only, and passes on what it is told", async () => {
		const ask = async (service: Service) =>
			await initialize("Sandbox", service, "https://sandbox.test", {
				organizationId: "org",
				projectId: "project",
			}).get("task", { ttlSeconds: 120 }).deletionState!();
		const refused = { state: "refused", refusedSince: 1_766_000_000_000 };
		const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json(refused),
		);
		expect(await ask({ fetch })).toEqual(refused);
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://sandbox.test/v1/sandboxes/task/deletion-state");
		expect(JSON.parse(String(init.body))).toEqual({
			scope: {
				organizationId: "org",
				projectId: "project",
				bindingName: "Sandbox",
				externalId: "task",
			},
		});
		await expect(
			ask({ fetch: async () => new Response("no route", { status: 404 }) }),
		).rejects.toMatchObject({
			code: "unsupported",
			message: "Sandbox deletion-state failed (status 404): no route",
		});
	});
	/** Calls every client method once; returns [route, launch] per request. */
	async function everyAction(
		namespace: SandboxNamespace,
		id: string,
		options: SandboxGetOptions = { ttlSeconds: 120 },
	) {
		const client = namespace.get(id, options);
		await client.exec("true");
		await client.execStream("true");
		await client.writeFile("/tmp/a", "x");
		await client.readFile("/tmp/a");
		await client.deleteFile("/tmp/a");
		await client.mkdir("/tmp/d");
		await client.listFiles("/tmp");
		await client.gitCheckout("https://example.test/repo.git");
		await client.setEnvVars({ A: "1" });
		await client.startProcess("agent", { processId: "p" });
		await client.listProcesses();
		await client.getProcess("p");
		await client.getProcessLogs("p");
		await client.streamProcessLogs("p");
		await client.killProcess("p");
		const session = await client.createSession();
		await session.readFile("/tmp/a");
		await session.killProcess("p");
		await client.inspect();
		await client.destroy();
	}
	const actionFetch = () =>
		vi.fn(async (url: string, _init: RequestInit) =>
			url.endsWith("/sessions")
				? Response.json({ sessionId: "session" })
				: url.endsWith("/exec-stream") || url.endsWith("/logs-stream")
					? new Response("out")
					: Response.json({
							stdout: "",
							stderr: "",
							exitCode: 0,
							success: true,
							entries: [],
							processes: [],
						}),
		);
	const launches = (fetch: ReturnType<typeof actionFetch>, id: string) =>
		fetch.mock.calls.map(([url, init]) => [
			url.replace(`https://sandbox.test/v1/sandboxes/${id}/`, ""),
			(JSON.parse(String(init.body)) as { launch?: unknown }).launch,
		]);
	const ttl = { ttlSeconds: 120 };
	/** What everyAction sends, in order. */
	const EVERY_LAUNCH = [
		["exec", ttl],
		["exec-stream", ttl],
		["files/write", ttl],
		["files/read", ttl],
		["files/delete", ttl],
		["files/mkdir", ttl],
		["files/list", ttl],
		["git-checkout", ttl],
		["env", ttl],
		["processes/start", ttl],
		["processes/list", ttl],
		["processes/get", ttl],
		["processes/logs", ttl],
		["processes/logs-stream", ttl],
		["processes/kill", ttl],
		["sessions", ttl],
		["files/read", ttl],
		["processes/kill", ttl],
		// Inspection and destroy never launch.
		["inspect", undefined],
		["destroy", undefined],
	];
	test("with an enforcing provider, get(id, { ttlSeconds }) sends the TTL with every action that can launch or resume", async () => {
		const fetch = actionFetch();
		const namespace = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
			capabilities: { launchTtlSeconds: true },
		});
		expect(namespace.capabilities?.launchTtlSeconds).toBe(true);
		expect(namespace.get("task").capabilities?.launchTtlSeconds).toBe(true);
		await everyAction(namespace, "task");
		expect(launches(fetch, "task")).toEqual(EVERY_LAUNCH);
		// Scope ids only: the capability flag is never sent.
		expect(
			JSON.parse(String(fetch.mock.calls[0][1].body)).scope,
		).not.toHaveProperty("capabilities");
		await namespace.get("plain").exec("true");
		expect(
			JSON.parse(String(fetch.mock.calls.at(-1)![1].body)),
		).not.toHaveProperty("launch");
	});
	test("without a known enforcing provider the TTL is still sent with every action that can launch, and not advertised", async () => {
		const fetch = actionFetch();
		const namespace = initialize("Sandbox", { fetch }, "https://sandbox.test", {
			organizationId: "org",
			projectId: "project",
		});
		expect(namespace.capabilities).toEqual({ readOnlyInspection: true });
		expect(namespace.get("task").capabilities).toEqual({
			readOnlyInspection: true,
		});
		await everyAction(namespace, "task");
		expect(launches(fetch, "task")).toEqual(EVERY_LAUNCH);
		await namespace.get("plain").exec("true");
		expect(
			JSON.parse(String(fetch.mock.calls.at(-1)![1].body)),
		).not.toHaveProperty("launch");
	});
	test("a binding and its clients report the TTL as soon as the platform knows it is enforced", () => {
		const capabilities = { launchTtlSeconds: false };
		const namespace = initialize(
			"Sandbox",
			{ fetch: vi.fn() },
			"https://sandbox.test",
			{ organizationId: "org", projectId: "project", capabilities },
		);
		const client = namespace.get("task");
		expect(client.capabilities).toEqual({ readOnlyInspection: true });
		capabilities.launchTtlSeconds = true;
		expect(namespace.capabilities?.launchTtlSeconds).toBe(true);
		expect(client.capabilities?.launchTtlSeconds).toBe(true);
		expect(Object.isFrozen(client.capabilities)).toBe(true);
	});
	test.each([
		{ launchTtlSeconds: true },
		{ launchMachineType: true },
		{ launchTtlSeconds: true, launchMachineType: true },
		{ launchTtlSeconds: false, launchMachineType: false },
	])("capabilities report each option on its own: %j", (known) => {
		const namespace = initialize(
			"Sandbox",
			{ fetch: vi.fn() },
			"https://sandbox.test",
			{ organizationId: "org", projectId: "project", capabilities: known },
		);
		const expected = {
			readOnlyInspection: true,
			...Object.fromEntries(Object.entries(known).filter(([, yes]) => yes)),
		};
		expect(namespace.capabilities).toEqual(expected);
		expect(namespace.get("task").capabilities).toEqual(expected);
		expect(Object.keys(namespace.capabilities!)).toEqual(Object.keys(expected));
	});
	test.each(["small", "default", "large"] as const)(
		"get(id, { machineType: %j }) is sent with every action that can launch, advertised or not",
		async (machineType) => {
			for (const capabilities of [undefined, { launchMachineType: true }]) {
				for (const options of [
					{ machineType },
					{ ttlSeconds: 120, machineType },
				]) {
					const fetch = actionFetch();
					const namespace = initialize(
						"Sandbox",
						{ fetch },
						"https://sandbox.test",
						{ organizationId: "org", projectId: "project", capabilities },
					);
					await everyAction(namespace, "task", options);
					expect(launches(fetch, "task")).toEqual(
						EVERY_LAUNCH.map(([action, sent]) => [action, sent && options]),
					);
				}
			}
		},
	);
	test.each(["xlarge", "", 4, null, ["large"]])(
		"get(id, { machineType: %j }) is refused before any request",
		(machineType) => {
			const fetch = vi.fn();
			const namespace = initialize(
				"Sandbox",
				{ fetch },
				"https://sandbox.test",
				{ organizationId: "org", projectId: "project" },
			);
			const ask = () =>
				namespace.get("task", { machineType: machineType as "large" });
			expect(ask).toThrow(
				expect.objectContaining({
					name: "TypeError",
					message: "Sandbox machineType must be one of: small, default, large",
				}),
			);
			expect(fetch).not.toHaveBeenCalled();
		},
	);
	test.each([0, -1, 1.5, Number.NaN, "60"])(
		"get(id, { ttlSeconds: %s }) is refused before any request",
		(ttlSeconds) => {
			const fetch = vi.fn();
			const namespace = initialize(
				"Sandbox",
				{ fetch },
				"https://sandbox.test",
				{ organizationId: "org", projectId: "project" },
			);
			expect(() =>
				namespace.get("task", { ttlSeconds: ttlSeconds as number }),
			).toThrow("positive integer");
			expect(fetch).not.toHaveBeenCalled();
		},
	);
}

describe("injected sandbox process contract", sdkTests);
