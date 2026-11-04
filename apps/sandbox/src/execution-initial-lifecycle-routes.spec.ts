import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrivateExecutionInitialRoutes } from "./execution-initial-lifecycle-routes.js";

const state = vi.hoisted(() => ({
	constructed: 0,
	requests: [] as Request[],
	throwing: false,
	waitForAbort: false,
}));
vi.mock("./execution-initial-lifecycle-service.js", () => ({
	createPrivateExecutionInitialLifecycleService: (...args: unknown[]) => {
		if (args.length) {
			throw Error("Unexpected injected args");
		}
		state.constructed++;
		return {
			handle: async (request: Request) => {
				state.requests.push(request);
				if (state.throwing) {
					throw Error("PRIVATE-sentinel-cause");
				}
				if (state.waitForAbort) {
					await new Promise<void>((resolve) =>
						request.signal.addEventListener("abort", () => resolve(), {
							once: true,
						}),
					);
				}
				return Response.json({
					method: request.method,
					url: request.url,
					headers: Object.fromEntries(request.headers),
					body: await request.text(),
					aborted: request.signal.aborted,
				});
			},
		};
	},
}));

const originalToken = process.env.SANDBOX_AUTH_TOKEN;
function app() {
	return new Hono().route(
		"/v1/sandboxes/_private_execution",
		createPrivateExecutionInitialRoutes(),
	);
}
function incoming(
	token?: string,
	body: BodyInit = "PUBLIC-opaque-body",
	signal?: AbortSignal,
	url = "https://sandbox-fixture.invalid/v1/sandboxes/_private_execution/initial",
) {
	return new Request(url, {
		method: "POST",
		body,
		signal,
		duplex: "half",
		headers: {
			"Content-Type": "application/json",
			...(token ? { Authorization: token } : {}),
			Cookie: "PRIVATE-caller-cookie",
			"X-Forwarded-Host": "wrong.invalid",
		},
	} as RequestInit & { duplex: "half" });
}
function privateRouteTests() {
	beforeEach(() => {
		process.env.SANDBOX_AUTH_TOKEN = "PUBLIC-internal-token";
		state.constructed = 0;
		state.requests = [];
		state.throwing = false;
		state.waitForAbort = false;
	});
	afterEach(() => {
		if (originalToken === undefined) {
			delete process.env.SANDBOX_AUTH_TOKEN;
		} else {
			process.env.SANDBOX_AUTH_TOKEN = originalToken;
		}
		vi.restoreAllMocks();
	});
	it("rejects injected composition arguments", () => {
		expect(() =>
			Reflect.apply(createPrivateExecutionInitialRoutes, undefined, [
				{ host: {} },
			]),
		).toThrow("EXECUTION_INITIAL_UNAVAILABLE");
		expect(state.constructed).toBe(0);
	});
	it("ordinary router construction needs no server configuration or Host constructor", () => {
		delete process.env.SANDBOX_AUTH_TOKEN;
		expect(() => app()).not.toThrow();
		expect(state.constructed).toBe(0);
	});
	it.each([
		undefined,
		"Bearer wrong",
		"Bearer PUBLIC.signed.worker",
		"Basic PUBLIC-internal-token",
	])(
		"rejects unauthorized transport %s before body or constructor",
		async (token) => {
			const request = incoming(token),
				response = await app().fetch(request);
			expect(response.status).toBe(401);
			expect(request.bodyUsed).toBe(false);
			expect(state.constructed).toBe(0);
			expect(state.requests).toHaveLength(0);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		},
	);
	it("a missing configured static secret never accepts a presented token", async () => {
		delete process.env.SANDBOX_AUTH_TOKEN;
		expect(
			(await app().fetch(incoming("Bearer PUBLIC-internal-token"))).status,
		).toBe(401);
		expect(state.constructed).toBe(0);
	});
	it("normalizes only the fixed URL, preserves body/method and retains ONE lazy Host across requests", async () => {
		const router = app();
		expect(state.constructed).toBe(0);
		for (const body of ["PUBLIC-first-body", "PUBLIC-second-body"]) {
			const response = await router.fetch(
				incoming("Bearer PUBLIC-internal-token", body),
			);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				url: "https://initial-host.invalid/execution-backends/initial",
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			});
		}
		expect(state.constructed).toBe(1);
		expect(state.requests).toHaveLength(2);
		expect([...state.requests[0].headers.keys()]).toEqual(["content-type"]);
	});
	it("never reconstructs an existing Host after a failed request and never leaks its error", async () => {
		const router = app();
		state.throwing = true;
		const failed = await router.fetch(incoming("Bearer PUBLIC-internal-token"));
		expect(failed.status).toBe(503);
		expect(await failed.text()).not.toContain("PRIVATE-sentinel");
		state.throwing = false;
		expect(
			(await router.fetch(incoming("Bearer PUBLIC-internal-token"))).status,
		).toBe(200);
		expect(state.constructed).toBe(1);
	});
	it("preserves original request abort propagation through normalization", async () => {
		const controller = new AbortController();
		state.waitForAbort = true;
		const pending = app().fetch(
			incoming(
				"Bearer PUBLIC-internal-token",
				"PUBLIC-body",
				controller.signal,
			),
		);
		await vi.waitFor(() => expect(state.requests).toHaveLength(1));
		controller.abort();
		await pending;
		expect(state.requests[0].signal.aborted).toBe(true);
		expect(state.constructed).toBe(1);
	});
	it("rejects URL aliases and methods without constructing Host", async () => {
		const router = app();
		for (const url of [
			"https://sandbox-fixture.invalid/v1/sandboxes/_private_execution/initial?target=wrong",
			"https://sandbox-fixture.invalid/v1/sandboxes/_private_execution/initial/stop",
			"https://sandbox-fixture.invalid/execution-backends/initial",
		]) {
			expect(
				(
					await router.fetch(
						incoming(
							"Bearer PUBLIC-internal-token",
							"PUBLIC-body",
							undefined,
							url,
						),
					)
				).status,
			).toBe(404);
		}
		expect(
			(
				await router.request(
					"https://sandbox-fixture.invalid/v1/sandboxes/_private_execution/initial",
					{ method: "GET" },
				)
			).status,
		).toBe(404);
		expect(state.constructed).toBe(0);
	});
}
describe(
	"private INITIAL transport adapter (mock Host; no owner qualification)",
	privateRouteTests,
);
