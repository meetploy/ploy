import { describe, expect, it, vi } from "vitest";

import publicIngress, { staticCacheControl } from "./public-ingress.js";

describe("public ingress", () => {
	it("strips reserved platform headers before core", async () => {
		const requestId = crypto.randomUUID();
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Request-Id")).toBe(requestId);
				expect(request.headers.get("X-Ploy-Host")).toBeNull();
				expect(request.headers.get("X-Ploy-Queue-Message")).toBeNull();
				expect(request.headers.get("X-Ploy-Workflow-Execute")).toBeNull();
				expect(request.headers.get("X-Ploy-Timer-Fire")).toBeNull();
				expect(request.headers.get("X-Ploy-Cron-Trigger")).toBeNull();
				expect(request.headers.get("X-Ploy-Asset-Fetch")).toBeNull();
				expect(request.headers.get("X-Ploy-Project-Id")).toBeNull();
				expect(request.headers.get("X-Ploy-Deployment-Id")).toBeNull();
				expect(request.headers.get("X-Ploy-Runtime-Host")).toBeNull();
				expect(request.headers.get("X-Ploy-Trusted-Internal")).toBeNull();
				expect(request.headers.get("X-Ploy-New-Private")).toBeNull();
				return new Response("ok");
			}),
		};
		const request = new Request("https://example.com", {
			headers: {
				"X-Request-Id": requestId,
				"X-Ploy-Host": "forged.example",
				"X-Ploy-Queue-Message": "message-id",
				"X-Ploy-Workflow-Execute": "execution-id",
				"X-Ploy-Timer-Fire": "true",
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Asset-Fetch": "deployment-id",
				"X-Ploy-Project-Id": "project-id",
				"X-Ploy-Deployment-Id": "deployment-id",
				"X-Ploy-Runtime-Host": "forged.example",
				"X-Ploy-Trusted-Internal": "true",
				"X-Ploy-New-Private": "forged",
			},
		});

		const response = await publicIngress.fetch(request, { core });

		expect(response.status).toBe(200);
		expect(core.fetch).toHaveBeenCalledTimes(1);
	});
});

describe("public ingress behind the Google load balancer", () => {
	it("rewrites client address and request id from edge headers", async () => {
		const forgedRequestId = crypto.randomUUID();
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Ploy-Edge")).toBeNull();
				expect(request.headers.get("X-Request-Id")).not.toBe(forgedRequestId);
				expect(request.headers.get("X-Request-Id")).toBeTruthy();
				expect(request.headers.get("X-Real-IP")).toBe("203.0.113.7");
				expect(request.headers.get("X-Forwarded-For")).toBe("203.0.113.7");
				return new Response("ok", {
					headers: {
						"X-Ploy-Response-Source": "application",
						"X-Ploy-Attempt-Id": "attempt",
						"Cache-Control": "no-store",
					},
				});
			}),
		};
		const request = new Request("https://example.com/_next/static/app.js", {
			headers: {
				"X-Ploy-Edge": "gclb",
				"X-Request-Id": forgedRequestId,
				"X-Ploy-Client-IP": "203.0.113.7",
				"X-Real-IP": "198.51.100.1",
				"X-Forwarded-For": "198.51.100.1, 203.0.113.7, 35.191.0.1",
			},
		});

		const response = await publicIngress.fetch(request, {
			core,
			PLOY_EDGE_GATEWAY_ENABLED: "true",
			PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP",
		});

		expect(response.headers.get("X-Ploy-Response-Source")).toBeNull();
		expect(response.headers.get("X-Ploy-Attempt-Id")).toBeNull();
		expect(response.headers.get("Cache-Control")).toBe(
			"public, max-age=3600, s-maxage=14400, immutable",
		);
	});

	it("leaves Caddy requests and responses untouched", async () => {
		const requestId = crypto.randomUUID();
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Request-Id")).toBe(requestId);
				expect(request.headers.get("X-Forwarded-For")).toBe("203.0.113.7");
				return new Response("ok", {
					headers: { "X-Ploy-Response-Source": "application" },
				});
			}),
		};
		const request = new Request("https://example.com/app.js", {
			headers: {
				"X-Request-Id": requestId,
				"X-Forwarded-For": "203.0.113.7",
			},
		});

		const response = await publicIngress.fetch(request, {
			core,
			PLOY_EDGE_GATEWAY_ENABLED: "true",
		});

		expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
		expect(response.headers.get("Cache-Control")).toBeNull();
	});
});

describe("public ingress without the Gateway edge enabled", () => {
	it("ignores a client-supplied Gateway marker", async () => {
		const requestId = crypto.randomUUID();
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Ploy-Edge")).toBeNull();
				expect(request.headers.get("X-Request-Id")).toBe(requestId);
				expect(request.headers.get("X-Forwarded-For")).toBe(
					"198.51.100.1, 203.0.113.7",
				);
				return new Response("ok", {
					headers: { "X-Ploy-Response-Source": "application" },
				});
			}),
		};
		const request = new Request("https://example.com/app.js", {
			headers: {
				"X-Ploy-Edge": "gclb",
				"X-Request-Id": requestId,
				"X-Forwarded-For": "198.51.100.1, 203.0.113.7",
			},
		});

		const response = await publicIngress.fetch(request, { core });

		expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
	});
});

describe("staticCacheControl", () => {
	it("matches the Caddy static rules", () => {
		expect(staticCacheControl("/_next/static/chunk.js")).toContain("immutable");
		expect(staticCacheControl("/logo.PNG")).toBe(
			"public, max-age=3600, s-maxage=14400",
		);
		expect(staticCacheControl("/api/data")).toBeNull();
	});
});

describe("trusted client IP header", () => {
	const env = { PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP" };

	it("applies to Caddy traffic too", async () => {
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Ploy-Client-IP")).toBeNull();
				expect(request.headers.get("X-Real-IP")).toBe("2001:db8::7");
				expect(request.headers.get("X-Forwarded-For")).toBe("2001:db8::7");
				return new Response("ok");
			}),
		};
		const request = new Request("https://example.com/", {
			headers: {
				"X-Ploy-Client-IP": "2001:DB8::7",
				"X-Forwarded-For": "198.51.100.1",
			},
		});

		await publicIngress.fetch(request, { core, ...env });
		expect(core.fetch).toHaveBeenCalledTimes(1);
	});

	it("drops client-supplied addresses when the edge sent none", async () => {
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Real-IP")).toBeNull();
				expect(request.headers.get("X-Forwarded-For")).toBeNull();
				return new Response("ok");
			}),
		};
		const request = new Request("https://example.com/", {
			headers: {
				"X-Ploy-Client-IP": "198.51.100.1, 203.0.113.7",
				"X-Real-IP": "198.51.100.1",
				"X-Forwarded-For": "198.51.100.1",
			},
		});

		await publicIngress.fetch(request, { core, ...env });
		expect(core.fetch).toHaveBeenCalledTimes(1);
	});
});
