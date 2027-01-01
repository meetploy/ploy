import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSandboxToken } from "@meetploy/shared";

import { SandboxLaunchError, SandboxProviderError } from "./launch-error.js";
import { createSandboxRoutes, isProviderUnavailable } from "./routes.js";

import type { SandboxManager } from "./manager.js";

// A stub manager is enough: these cases guard the routing and auth contract the
// SDK depends on. `launch` records the options it receives.
const launches: unknown[] = [];
const stubManager = {
	// As on Boat: the runtime enforces a per-launch TTL and applies a size.
	launchTtlSeconds: true,
	launchMachineType: true,
	launch: (scope: { externalId: string }, launch?: unknown) => {
		launches.push(launch);
		return Promise.resolve({
			id: "x",
			externalId: scope.externalId,
			status: "running",
		});
	},
	exec: () => Promise.reject(new Error("docker exec failed: /internal/path")),
	activeIds: (ids: string[]) => ids,
	reuseBuild: (_scope: unknown, launch?: unknown) => {
		launches.push(launch);
		return Promise.resolve(true);
	},
	releaseBuild: () => Promise.resolve(),
} as unknown as SandboxManager;

const app = new Hono();
app.route("/v1/sandboxes", createSandboxRoutes(stubManager));

const scope = {
	organizationId: "org",
	projectId: "proj",
	bindingName: "Sandbox",
	externalId: "demo",
};

const SECRET = "a-test-secret-that-is-at-least-32-chars";

afterEach(() => {
	launches.length = 0;
	delete process.env.NODE_ENV;
	delete process.env.PLOY_AI_TOKEN_SECRET;
	delete process.env.SANDBOX_AUTH_TOKEN;
});

describe("sandbox HTTP routing", () => {
	test.each(["launch", "resume", "exec", "files/read", "env", "destroy"])(
		"rejects a revoked project scope on %s even with an unexpired token",
		async (action) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const token = await createSandboxToken("org", "proj", "dep");
			const authorizeScope = vi.fn().mockResolvedValue(false);
			const guarded = createSandboxRoutes(stubManager, { authorizeScope });
			const res = await guarded.request(`/demo/${action}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({
					scope: { ...scope, organizationId: "new-org" },
				}),
			});
			expect(res.status).toBe(401);
			expect(authorizeScope).toHaveBeenCalledWith(
				expect.objectContaining({
					organizationId: "org",
					projectId: "proj",
					deploymentId: "dep",
				}),
			);
			expect(launches).toEqual([]);
		},
	);

	test("fails closed if current scope authorization cannot be checked", async () => {
		const guarded = createSandboxRoutes(stubManager, {
			authorizeScope: () => Promise.reject(new Error("Database unavailable")),
		});
		guarded.onError(() => new Response("Unavailable", { status: 503 }));
		const res = await guarded.request("/demo/launch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(503);
		expect(launches).toEqual([]);
	});

	test("rechecks project scope even for a trusted API relay", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const guarded = createSandboxRoutes(stubManager, {
			authorizeScope: () => Promise.resolve(false),
		});
		const res = await guarded.request("/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(401);
		expect(launches).toEqual([]);
	});

	test("routes /v1/sandboxes/:externalId/launch (401 on missing scope, not 404)", async () => {
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(401);
	});

	test("routes the per-id exec path and validates the command", async () => {
		const res = await app.request("/v1/sandboxes/demo/exec", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(400);
	});

	test("routes nested file paths under :externalId", async () => {
		const res = await app.request("/v1/sandboxes/demo/files/write", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(400);
	});

	test("unknown action 404s", async () => {
		const res = await app.request("/v1/sandboxes/demo/bogus", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(404);
	});

	test("production rejects a forged body scope with no token", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const res = await app.request("/v1/sandboxes/victim/launch", {
			method: "POST",
			headers: { "content-type": "application/json" },
			// A valid-looking scope for someone else's project, but no signed token.
			body: JSON.stringify({
				scope: { ...scope, projectId: "victim-project", externalId: "victim" },
			}),
		});
		expect(res.status).toBe(401);
		// Production keeps the reason in the logs only.
		await expect(res.json()).resolves.toEqual({
			error: "Unauthorized sandbox request",
		});
	});

	test("production accepts a valid signed token and derives its scope", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const token = await createSandboxToken("org", "proj", "dep");
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(200);
	});

	test("production accepts the static auth token and trusts the body scope", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(200);
	});

	test.each([
		["processes/peek", { scope, processId: "p" }],
		["files/download", { scope, path: "out.tar" }],
	])(
		"%s reports a provider outage as unavailable instead of throwing",
		async (action, body) => {
			process.env.NODE_ENV = "production";
			process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
			const outage = new Error("boat command failed: HTTP 502", {
				cause: Object.assign(new Error("Response returned an error code"), {
					response: { status: 502 },
				}),
			});
			const failing = createSandboxRoutes({
				peekProcess: () => Promise.reject(outage),
				download: () => Promise.reject(outage),
			} as unknown as SandboxManager);
			const res = await failing.request(`/demo/${action}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer a-long-static-shared-secret",
				},
				body: JSON.stringify(body),
			});
			expect(res.status).toBe(503);
			expect(await res.json()).toMatchObject({ code: "unavailable" });
		},
	);

	test("production rejects a wrong static auth token", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer wrong-secret",
			},
			body: JSON.stringify({ scope }),
		});
		expect(res.status).toBe(401);
	});

	test("/active requires auth in production", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const unauth = await app.request("/v1/sandboxes/active", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ids: ["x"] }),
		});
		expect(unauth.status).toBe(401);

		const ok = await app.request("/v1/sandboxes/active", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({ ids: ["x"] }),
		});
		expect(ok.status).toBe(200);
	});

	test("outside production the failure reason is returned", async () => {
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer wrong-secret",
			},
			body: JSON.stringify({ scope }),
		});
		await expect(res.json()).resolves.toMatchObject({
			reason: "static-token-mismatch (Bearer != SANDBOX_AUTH_TOKEN)",
		});
	});

	test("/active refuses a worker's signed scope token", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const token = await createSandboxToken("org", "proj");
		const res = await app.request("/v1/sandboxes/active", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ ids: ["x"] }),
		});
		expect(res.status).toBe(401);
	});

	test("a worker can't set reserved launch options", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const token = await createSandboxToken("org", "proj");
		const res = await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({
				scope,
				launch: {
					image: "attacker/image",
					keepAlive: true,
					aiUrl: "https://evil.example",
					aiToken: "forged",
					sleepAfterS: 999999,
					envVars: { FOO: "bar" },
				},
			}),
		});
		expect(res.status).toBe(200);
		expect(launches[0]).toEqual({ envVars: { FOO: "bar" }, sleepAfterS: 600 });
	});

	test.each([
		[undefined, 120, 120],
		[undefined, 999999, 86400],
		["900", 600, 600],
		["900", 3600, 900],
	])(
		"a worker can shorten, never extend, the sandbox TTL (BOAT_TTL_SECONDS=%s, %s -> %s)",
		async (configured, requested, expected) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			if (configured === undefined) {
				delete process.env.BOAT_TTL_SECONDS;
			} else {
				process.env.BOAT_TTL_SECONDS = configured;
			}
			try {
				const token = await createSandboxToken("org", "proj");
				const res = await app.request("/v1/sandboxes/demo/launch", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${token}`,
					},
					body: JSON.stringify({ scope, launch: { ttlSeconds: requested } }),
				});
				expect(res.status).toBe(200);
				expect(launches[0]).toEqual({ ttlSeconds: expected });
			} finally {
				delete process.env.BOAT_TTL_SECONDS;
			}
		},
	);

	test.each([0, -5, 1.5, "60"])(
		"an invalid launch ttlSeconds (%s) is a 400 and never launches",
		async (ttlSeconds) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const token = await createSandboxToken("org", "proj");
			const res = await app.request("/v1/sandboxes/demo/launch", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({ scope, launch: { ttlSeconds } }),
			});
			expect(res.status).toBe(400);
			expect(launches).toEqual([]);
		},
	);

	test.each(["xlarge", "", 4, null, ["large"], { type: "large" }])(
		"an unknown launch machineType (%j) is a readable 400 and never launches",
		async (machineType) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const token = await createSandboxToken("org", "proj");
			for (const action of ["launch", "resume", "exec"]) {
				const res = await app.request(`/v1/sandboxes/demo/${action}`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${token}`,
					},
					body: JSON.stringify({
						scope,
						command: "true",
						launch: { machineType },
					}),
				});
				expect(res.status).toBe(400);
				expect(await res.text()).toContain(
					"launch.machineType must be one of: small, default, large",
				);
			}
			expect(launches).toEqual([]);
		},
	);

	test.each(["small", "default", "large", "xlarge"])(
		"a build still starts on %s",
		async (machineType) => {
			process.env.NODE_ENV = "production";
			process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
			const res = await app.request(
				`/v1/sandboxes/${encodeURIComponent("ploy-build:abc")}/launch`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: "Bearer a-long-static-shared-secret",
					},
					body: JSON.stringify({
						scope: { ...scope, externalId: "ploy-build:abc" },
						launch: { machineType },
					}),
				},
			);
			expect(res.status).toBe(200);
			expect(launches).toEqual([{ machineType }]);
		},
	);

	test("a trusted caller keeps its launch options", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const launch = { image: "ploy/runtime", keepAlive: true, aiToken: "t" };
		await app.request("/v1/sandboxes/demo/launch", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({ scope, launch }),
		});
		expect(launches[0]).toEqual(launch);
	});

	test("reserved sandbox ids are refused to workers", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const token = await createSandboxToken("org", "proj");
		const res = await app.request(
			`/v1/sandboxes/${encodeURIComponent("ploy-build:abc")}/launch`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${token}`,
				},
				body: JSON.stringify({ scope }),
			},
		);
		expect(res.status).toBe(401);
	});

	test.each(["build/reuse", "build/release"])(
		"%s is only for the trusted builder and build sandboxes",
		async (action) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
			const build = encodeURIComponent("ploy-build:abc");
			const post = (id: string, authorization: string, externalId = id) =>
				app.request(`/v1/sandboxes/${id}/${action}`, {
					method: "POST",
					headers: { "content-type": "application/json", authorization },
					body: JSON.stringify({
						scope: { ...scope, externalId: decodeURIComponent(externalId) },
						launch: { keepAlive: false },
					}),
				});
			const worker = `Bearer ${await createSandboxToken("org", "proj")}`;
			const trusted = "Bearer a-long-static-shared-secret";
			expect((await post("demo", worker)).status).toBe(401);
			expect((await post("demo", trusted)).status).toBe(400);
			const ok = await post(build, trusted);
			expect(ok.status).toBe(200);
			if (action === "build/reuse") {
				expect(await ok.json()).toEqual({ reused: true });
				expect(launches[0]).toEqual({ keepAlive: false });
			}
		},
	);

	test("production errors return only a request id", async () => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const token = await createSandboxToken("org", "proj");
		const res = await app.request("/v1/sandboxes/demo/exec", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ scope, command: "true" }),
		});
		expect(res.status).toBe(500);
		const body = (await res.json()) as { error: string; requestId: string };
		expect(body.error).toBe("Sandbox exec failed");
		expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
	});
});

describe("isProviderUnavailable", () => {
	const httpError = (status: number) =>
		Object.assign(new Error("Response returned an error code"), {
			response: { status },
		});

	test.each([502, 503, 504])(
		"treats provider HTTP %i as an outage",
		(status) => {
			expect(isProviderUnavailable(httpError(status))).toBe(true);
			expect(
				isProviderUnavailable(
					new Error("boat delete failed: HTTP 502", {
						cause: httpError(status),
					}),
				),
			).toBe(true);
		},
	);

	test("treats an unreachable provider as an outage", () => {
		expect(
			isProviderUnavailable(
				new Error("boat get failed", {
					cause: new Error("request failed", {
						cause: new TypeError("fetch failed"),
					}),
				}),
			),
		).toBe(true);
	});

	test.each([400, 404, 409, 500])(
		"keeps HTTP %i a request failure",
		(status) => {
			expect(isProviderUnavailable(httpError(status))).toBe(false);
		},
	);

	test("keeps plain errors request failures", () => {
		expect(isProviderUnavailable(new Error("Cannot stop Boat sandbox"))).toBe(
			false,
		);
	});
});

describe("sandbox start limits", () => {
	test("reports a provider start limit as a 429 and logs an error", async () => {
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const error = vi.fn();
		const failure = Object.assign(new Error("boat resume failed: HTTP 429"), {
			code: "start_limit",
			startLimit: { window: "day", limit: 200, used: 200 },
		});
		const limited = new Hono().route(
			"/v1/sandboxes",
			createSandboxRoutes(
				{ launch: () => Promise.reject(failure) } as unknown as SandboxManager,
				{ logger: { info: vi.fn(), warn: vi.fn(), error } },
			),
		);
		const res = await limited.request("/v1/sandboxes/ploy-build:p:b/launch", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				authorization: "Bearer a-long-static-shared-secret",
			},
			body: JSON.stringify({
				scope: { ...scope, externalId: "ploy-build:p:b" },
			}),
		});
		expect(res.status).toBe(429);
		await expect(res.json()).resolves.toMatchObject({
			code: "start_limit",
			error: expect.stringMatching(
				/^Build sandbox start limit reached \(200\/200 starts this day\)/,
			),
		});
		expect(error).toHaveBeenCalledWith("Build sandbox start limit reached", {
			action: "launch",
			window: "day",
			limit: 200,
			used: 200,
		});
	});
});

/**
 * Every route whose manager method reaches `ensureRunning` (and so can launch
 * or resume the sandbox), the method it calls and the body it needs.
 */
const WAKING_ROUTES: [string, string, Record<string, unknown>][] = [
	["launch", "launch", {}],
	["resume", "launch", {}],
	["sessions", "createSession", {}],
	["exec", "exec", { command: "true" }],
	["exec-stream", "execStream", { command: "true" }],
	["files/write", "writeFile", { path: "/a", content: "x" }],
	["files/read", "readFile", { path: "/a" }],
	["files/delete", "deleteFile", { path: "/a" }],
	["files/mkdir", "mkdir", { path: "/d" }],
	["files/list", "listFiles", { path: "/" }],
	["git-checkout", "gitCheckout", { repoUrl: "https://example.test/r.git" }],
	["env", "setEnvVars", { vars: { A: "1" } }],
	["processes/start", "startProcess", { command: "agent" }],
	["processes/list", "listProcesses", {}],
	["processes/get", "getProcess", { processId: "p" }],
	["processes/logs", "getProcessLogs", { processId: "p" }],
	["processes/logs-stream", "streamProcessLogs", { processId: "p" }],
	["processes/kill", "killProcess", { processId: "p" }],
];

/**
 * Routes whose manager method never reaches `ensureRunning`: they read or end
 * state, or (build/*, files/download) are trusted-only and never wake a
 * sleeping sandbox. A new route must be listed in one of the two tables.
 */
const NON_WAKING_ROUTES = [
	"capabilities",
	"can-start",
	"active",
	"info",
	"inspect",
	"resource-record",
	"deletion-state",
	"files/download",
	"processes/peek",
	"stop",
	"stop-run",
	"build/reuse",
	"build/release",
	"destroy",
];

/** The same routes for operators, with a condition; see `guardable`. */
const GUARDED_ROUTES: [string, string, object, object][] = [
	["resume", "launch", {}, { resumeOnly: true }],
	["exec", "exec", { command: "true" }, { requireRunning: true }],
	[
		"files/write",
		"writeFile",
		{ path: "/a", content: "x" },
		{ requireRunning: true },
	],
	[
		"processes/start",
		"startProcess",
		{ command: "a" },
		{ requireRunning: true },
	],
	[
		"processes/kill",
		"killProcess",
		{ processId: "p" },
		{ requireRunning: true },
	],
];

test("every sandbox route is classified as waking (carries the TTL) or not", () => {
	const registered = createSandboxRoutes(stubManager)
		.routes.filter((route) => route.method !== "ALL")
		.map((route) => route.path.replace(/^\/(:externalId\/)?/, ""));
	const classified = [
		...WAKING_ROUTES.map(([action]) => action),
		...NON_WAKING_ROUTES,
		...GUARDED_ROUTES.map(([action]) => `guarded/${action}`),
		"guarded/destroy",
	];
	expect([...new Set(registered)].sort()).toEqual([...classified].sort());
});

describe("a failed start in production", () => {
	const PRIVATE = "private-provider-text";
	const call = async (
		action: string,
		method: string,
		body: Record<string, unknown>,
		failure: Error,
	) => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const response = await createSandboxRoutes(
			{
				[method]: () => Promise.reject(failure),
			} as unknown as SandboxManager,
			{ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
		).request(`/demo/${action}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${await createSandboxToken("org", "proj")}`,
			},
			body: JSON.stringify({ scope, ...body }),
		});
		return { status: response.status, body: await response.json() };
	};

	test.each(WAKING_ROUTES)(
		"%s names it by code and gives away nothing of the cause",
		async (action, method, body) => {
			const failure = new SandboxLaunchError(
				new SandboxProviderError(PRIVATE, { cause: new Error(PRIVATE) }),
				{
					sandboxId: "private-sandbox",
					projectId: "private-project",
					containerId: "private-container",
					provider: "private-provider",
					phase: "readiness",
				},
			);
			expect(await call(action, method, body, failure)).toEqual({
				status: 500,
				body: {
					error: `Sandbox ${action} failed`,
					code: "sandbox_initialization_failed",
					requestId: expect.any(String),
				},
			});
		},
	);

	test.each(
		WAKING_ROUTES.flatMap(([action, method, body]) => [
			[action, "a plain error", method, body, new Error(PRIVATE)] as const,
			[
				action,
				"a provider error with a code",
				method,
				body,
				Object.assign(new SandboxProviderError(PRIVATE), { code: PRIVATE }),
			] as const,
		]),
	)("%s has no code for %s", async (action, _name, method, body, failure) => {
		expect(await call(action, method, body, failure)).toEqual({
			status: 500,
			body: {
				error: `Sandbox ${action} failed`,
				requestId: expect.any(String),
			},
		});
	});
});

describe("launch TTL on every route that can wake the sandbox", () => {
	const calls: { method: string; args: unknown[] }[] = [];
	/** A manager whose every method records its arguments. */
	const recording = (enforces: boolean, appliesSizes = enforces) =>
		new Proxy(
			{},
			{
				get(_target, method: string) {
					if (method === "launchTtlSeconds") {
						return enforces;
					}
					if (method === "launchMachineType") {
						return appliesSizes;
					}
					if (method === "guards") {
						return ["require-running"];
					}
					return (...args: unknown[]) => {
						calls.push({ method, args });
						return Promise.resolve(
							method === "execStream" || method === "streamProcessLogs"
								? new ReadableStream()
								: { id: "x", externalId: "demo", status: "running" },
						);
					};
				},
			},
		) as unknown as SandboxManager;
	const worker = async () =>
		`Bearer ${await createSandboxToken("org", "proj")}`;
	const post = (
		routes: Hono,
		action: string,
		authorization: string,
		body: Record<string, unknown>,
	) =>
		routes.request(`/demo/${action}`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization },
			body: JSON.stringify({ scope, ...body }),
		});

	afterEach(() => {
		calls.length = 0;
		delete process.env.BOAT_TTL_SECONDS;
	});

	test.each(WAKING_ROUTES)(
		"%s passes a worker's launch TTL to manager.%s",
		async (action, method, body) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const routes = createSandboxRoutes(recording(true));
			const res = await post(routes, action, await worker(), {
				...body,
				launch: { ttlSeconds: 120 },
			});
			expect(res.status).toBe(200);
			expect(calls).toHaveLength(1);
			expect(calls[0].method).toBe(method);
			expect(calls[0].args).toContainEqual(
				expect.objectContaining({ ttlSeconds: 120 }),
			);
		},
	);

	test.each(
		WAKING_ROUTES.flatMap(([action, method, body]) => [
			[action, method, 120, 120, body] as const,
			[action, method, 86400, 600, body] as const,
		]),
	)(
		"%s gives manager.%s min(worker TTL %s, BOAT_TTL_SECONDS=600) = %s",
		async (action, method, requested, expected, body) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			process.env.BOAT_TTL_SECONDS = "600";
			const routes = createSandboxRoutes(recording(true));
			const res = await post(routes, action, await worker(), {
				...body,
				launch: { ttlSeconds: requested },
			});
			expect(res.status).toBe(200);
			expect(calls.map((call) => call.method)).toEqual([method]);
			expect(calls[0].args).toContainEqual(
				expect.objectContaining({ ttlSeconds: expected }),
			);
		},
	);

	test.each(WAKING_ROUTES)(
		"%s refuses a worker's launch TTL with 400 when the provider cannot enforce it",
		async (action, _method, body) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const routes = createSandboxRoutes(recording(false));
			const res = await post(routes, action, await worker(), {
				...body,
				launch: { ttlSeconds: 120 },
			});
			expect(res.status).toBe(400);
			await expect(res.text()).resolves.toContain("not supported");
			expect(calls).toEqual([]);
			// Without a TTL the same call still works on that provider.
			const plain = await post(routes, action, await worker(), body);
			expect(plain.status).toBe(200);
		},
	);

	test("a trusted caller's TTL is kept on any provider (the builder sets its own)", async () => {
		process.env.NODE_ENV = "production";
		process.env.SANDBOX_AUTH_TOKEN = "a-long-static-shared-secret";
		const routes = createSandboxRoutes(recording(false));
		const res = await post(
			routes,
			"launch",
			"Bearer a-long-static-shared-secret",
			{
				launch: { ttlSeconds: 4200 },
			},
		);
		expect(res.status).toBe(200);
		expect(calls[0].args[1]).toEqual({ ttlSeconds: 4200 });
	});

	test.each([true, false])(
		"GET /capabilities reports launchTtlSeconds=%s from the runtime",
		async (enforces) => {
			const res = await createSandboxRoutes(recording(enforces)).request(
				"/capabilities",
			);
			expect(res.status).toBe(200);
			await expect(res.json()).resolves.toEqual({
				launchTtlSeconds: enforces,
				launchMachineType: enforces,
				guards: ["require-running"],
			});
		},
	);

	test("GET /capabilities reports each option on its own", async () => {
		const res = await createSandboxRoutes(recording(true, false)).request(
			"/capabilities",
		);
		await expect(res.json()).resolves.toEqual({
			launchTtlSeconds: true,
			launchMachineType: false,
			guards: ["require-running"],
		});
	});

	test("GET /capabilities adds the guards of the service's other routes", async () => {
		const res = await createSandboxRoutes(recording(true), {
			guards: ["expected-revision"],
		}).request("/capabilities");
		await expect(res.json()).resolves.toMatchObject({
			guards: ["require-running", "expected-revision"],
		});
	});

	describe("operator guards", () => {
		const OPERATOR = "a-long-static-shared-secret-for-api";
		beforeEach(() => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			process.env.SANDBOX_AUTH_TOKEN = OPERATOR;
		});

		test.each(GUARDED_ROUTES)(
			"guarded/%s sets its condition on manager.%s",
			async (action, method, body, condition) => {
				const routes = createSandboxRoutes(recording(true));
				const launch = { ttlSeconds: 60 };
				const input = { ...body, launch };
				expect(
					(await post(routes, `guarded/${action}`, `Bearer ${OPERATOR}`, input))
						.status,
				).toBe(200);
				expect(
					(await post(routes, action, `Bearer ${OPERATOR}`, input)).status,
				).toBe(200);
				expect(calls.map((call) => call.method)).toEqual([method, method]);
				expect(calls[0].args).toContainEqual({ ...launch, ...condition });
				expect(calls[1].args).toContainEqual(launch);
			},
		);

		test("only guarded/destroy asks for a receipt", async () => {
			const routes = createSandboxRoutes(recording(true));
			await post(routes, "destroy", `Bearer ${OPERATOR}`, {});
			await post(routes, "guarded/destroy", `Bearer ${OPERATOR}`, {});
			expect(calls.map(({ args }) => args.length)).toEqual([1, 3]);
			expect(calls[1].args[2]).toEqual({ confirmErasure: true });
		});

		test.each(GUARDED_ROUTES)(
			"a worker cannot reach guarded/%s",
			async (action, _method, body) => {
				const routes = createSandboxRoutes(recording(true));
				expect(
					(await post(routes, `guarded/${action}`, await worker(), { ...body }))
						.status,
				).toBe(401);
				expect(calls).toEqual([]);
			},
		);

		test.each([{ requireRunning: true }, { resumeOnly: true }])(
			"a worker's condition %j is refused, never dropped",
			async (launch) => {
				const res = await post(
					createSandboxRoutes(recording(true)),
					"exec",
					await worker(),
					{ command: "true", launch },
				);
				expect(res.status).toBe(400);
				expect(calls).toEqual([]);
			},
		);
	});

	test.each(
		WAKING_ROUTES.flatMap(([action, method, body]) =>
			["small", "default", "large"].map(
				(machineType) => [action, machineType, method, body] as const,
			),
		),
	)(
		"%s passes a worker's machine size %s to manager.%s",
		async (action, machineType, method, body) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const routes = createSandboxRoutes(recording(true));
			const res = await post(routes, action, await worker(), {
				...body,
				launch: { machineType },
			});
			expect(res.status).toBe(200);
			expect(calls.map((call) => call.method)).toEqual([method]);
			expect(calls[0].args).toContainEqual(
				expect.objectContaining({ machineType }),
			);
		},
	);

	test.each(WAKING_ROUTES)(
		"%s refuses a worker's machine size with 400 when the provider has no sizes",
		async (action, _method, body) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			const routes = createSandboxRoutes(recording(true, false));
			const res = await post(routes, action, await worker(), {
				...body,
				launch: { machineType: "small" },
			});
			expect(res.status).toBe(400);
			await expect(res.text()).resolves.toContain(
				"launch.machineType is not supported",
			);
			expect(calls).toEqual([]);
		},
	);

	test.each([
		["3600.5", 3600],
		["0.5", 1],
	])(
		"a fractional BOAT_TTL_SECONDS=%s caps a worker at %s, never the 24 h fallback",
		async (configured, ceiling) => {
			process.env.NODE_ENV = "production";
			process.env.PLOY_AI_TOKEN_SECRET = SECRET;
			process.env.BOAT_TTL_SECONDS = configured;
			const routes = createSandboxRoutes(recording(true));
			await post(routes, "launch", await worker(), {
				launch: { ttlSeconds: 86400 },
			});
			expect(calls[0].args[1]).toMatchObject({ ttlSeconds: ceiling });
		},
	);
});

describe("a start that the provider refuses, in production", () => {
	const PRIVATE = "private-provider-text";
	const refuse = async (
		action: string,
		method: string,
		body: Record<string, unknown>,
		fields: Record<string, unknown>,
		status = 429,
	) => {
		process.env.NODE_ENV = "production";
		process.env.PLOY_AI_TOKEN_SECRET = SECRET;
		const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const failure = new SandboxLaunchError(
			Object.assign(
				new SandboxProviderError(PRIVATE, {
					cause: Object.assign(new Error(PRIVATE), { response: { status } }),
				}),
				fields,
			),
			{
				sandboxId: "private-sandbox",
				projectId: "private-project",
				containerId: "private-container",
				provider: "private-provider",
				phase: "creation",
			},
		);
		const response = await createSandboxRoutes(
			{
				[method]: () => Promise.reject(failure),
			} as unknown as SandboxManager,
			{ logger },
		).request(`/demo/${action}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${await createSandboxToken("org", "proj")}`,
			},
			body: JSON.stringify({ scope, ...body }),
		});
		return { status: response.status, body: await response.json(), logger };
	};
	const startLimit = { window: "day", limit: 200, used: 199 };

	test.each(["launch", "resume"])(
		"%s answers 429 start_limit, with the account's numbers only in the log",
		async (action) => {
			const { status, body, logger } = await refuse(
				action,
				"launch",
				{},
				{ code: "start_limit", startLimit },
			);
			expect({ status, body }).toEqual({
				status: 429,
				body: {
					error:
						"Sandbox start limit reached. The sandbox provider's plan limit on sandbox starts is exhausted; retry after it resets.",
					code: "start_limit",
				},
			});
			expect(logger.error).toHaveBeenCalledWith(
				"Sandbox start limit reached",
				expect.objectContaining({
					action,
					...startLimit,
					sandboxId: "private-sandbox",
				}),
			);
		},
	);

	test.each([429, 503])(
		"launch answers 503 capacity when the provider said %i",
		async (providerStatus) => {
			const { status, body, logger } = await refuse(
				"launch",
				"launch",
				{},
				{ code: "capacity" },
				providerStatus,
			);
			expect({ status, body }).toEqual({
				status: 503,
				body: {
					error: "Build capacity temporarily unavailable",
					code: "capacity",
				},
			});
			expect(logger.warn).toHaveBeenCalledWith(
				"Sandbox launch failed: no capacity",
				expect.objectContaining({ sandboxId: "private-sandbox" }),
			);
		},
	);

	test.each(
		WAKING_ROUTES.filter(([, method]) => method !== "launch").flatMap(
			([action, method, body]) =>
				["start_limit", "capacity"].map(
					(code) => [action, code, method, body] as const,
				),
		),
	)(
		"%s keeps status and text and names %s",
		async (action, code, method, body) => {
			const answer = await refuse(action, method, body, { code, startLimit });
			expect({ status: answer.status, body: answer.body }).toEqual({
				status: 500,
				body: {
					error: `Sandbox ${action} failed`,
					code,
					requestId: expect.any(String),
				},
			});
			expect(answer.logger.error).toHaveBeenCalledWith(
				`Sandbox ${action} failed`,
				expect.objectContaining({ code, sandboxId: "private-sandbox" }),
			);
		},
	);

	test("an answer that already had a code keeps it", async () => {
		const { status, body } = await refuse(
			"exec",
			"exec",
			{ command: "true" },
			{ code: "capacity" },
			503,
		);
		expect({ status, body }).toEqual({
			status: 503,
			body: {
				error: "Sandbox provider temporarily unavailable",
				code: "unavailable",
				requestId: expect.any(String),
			},
		});
	});

	test("a code of the cause that Ploy does not know stays inside", async () => {
		const { body } = await refuse(
			"exec",
			"exec",
			{ command: "true" },
			{ code: PRIVATE },
		);
		expect(JSON.stringify(body)).not.toContain("private");
	});
});
