import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPlatformMetricsMiddleware } from "./platform-http-metrics.js";
import { recordPlatformHttpRequest } from "./platform-metrics.js";

vi.mock("./platform-metrics.js", () => ({
	recordPlatformHttpRequest: vi.fn(),
}));

function createApp() {
	const app = new Hono();
	app.use("*", createPlatformMetricsMiddleware());
	app.onError((error, c) =>
		c.text("handled", error instanceof HTTPException ? error.status : 500),
	);
	return app;
}

describe("createPlatformMetricsMiddleware", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("records the final successful response after downstream middleware", async () => {
		const app = createApp();
		app.use("*", async (c, next) => {
			await next();
			c.res = new Response(null, { status: 202 });
		});
		app.get("/resource", (c) => c.text("ok"));

		expect((await app.request("/resource")).status).toBe(202);
		expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(202);
	});

	it("records explicit 4xx responses", async () => {
		const app = createApp();
		app.post("/resource", (c) => c.text("invalid", 422));

		expect((await app.request("/resource", { method: "POST" })).status).toBe(
			422,
		);
		expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(422);
	});

	it.each([403, 503] as const)(
		"records handled HTTP exceptions as %i",
		async (status) => {
			const app = createApp();
			app.get("/resource", () => {
				throw new HTTPException(status);
			});

			expect((await app.request("/resource")).status).toBe(status);
			expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(status);
		},
	);

	it("records unexpected errors after onError renders the response", async () => {
		const app = createApp();
		app.get("/resource", () => {
			throw new Error("failure");
		});

		expect((await app.request("/resource")).status).toBe(500);
		expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(500);
	});

	it("records unmatched routes", async () => {
		expect((await createApp().request("/missing")).status).toBe(404);
		expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(404);
	});

	it.each(["/", "/livez", "/readyz", "/health", "/healthz", "/metrics"])(
		"excludes the exact probe path %s even on failure and with a query string",
		async (path) => {
			const app = createApp();
			app.get(path, () => {
				throw new HTTPException(503);
			});

			expect((await app.request(`${path}?probe=true`)).status).toBe(503);
			expect(recordPlatformHttpRequest).not.toHaveBeenCalled();
		},
	);

	it("does not exclude non-probe routes sharing a probe prefix", async () => {
		const app = createApp();
		app.get("/health/details", (c) => c.text("ok"));

		await app.request("/health/details");
		expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(200);
	});

	it("records independently of diagnostic logging and the collector enable flag", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "false");
		vi.stubEnv("PLOY_METRICS_ENABLED", "false");
		const app = createApp();
		app.get("/resource", (c) => c.text("ok"));

		await app.request("/resource");
		expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(200);
	});
});

it("records root business requests rather than treating POST as a probe", async () => {
	vi.clearAllMocks();
	const app = createApp();
	app.post("/", (c) => c.text("failed", 500));
	expect((await app.request("/", { method: "POST" })).status).toBe(500);
	expect(recordPlatformHttpRequest).toHaveBeenCalledExactlyOnceWith(500);
});

it("excludes HEAD health probes", async () => {
	vi.clearAllMocks();
	const app = createApp();
	app.get("/readyz", (c) => c.text("ok"));
	expect((await app.request("/readyz", { method: "HEAD" })).status).toBe(200);
	expect(recordPlatformHttpRequest).not.toHaveBeenCalled();
});
