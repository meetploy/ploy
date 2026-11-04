import { describe, expect, it, vi } from "vitest";

import publicIngress from "./public-ingress.js";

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
				expect(request.headers.get("X-Ploy-Email-Trigger")).toBeNull();
				expect(request.headers.get("X-Ploy-Email-From")).toBeNull();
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
				"X-Ploy-Email-Trigger": "true",
				"X-Ploy-Email-From": "forged@example.com",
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

describe("public ingress without a trusted client IP header", () => {
	it("passes the proxy's client address headers through", async () => {
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Ploy-Client-IP")).toBeNull();
				expect(request.headers.get("X-Forwarded-For")).toBe(
					"198.51.100.1, 203.0.113.7",
				);
				return new Response("ok");
			}),
		};
		const request = new Request("https://example.com/", {
			headers: {
				"X-Ploy-Client-IP": "192.0.2.1",
				"X-Forwarded-For": "198.51.100.1, 203.0.113.7",
			},
		});

		await publicIngress.fetch(request, { core });
		expect(core.fetch).toHaveBeenCalledTimes(1);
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

it("preserves untrusted analytics context without admitting any reserved platform header", async () => {
	const context = "10000000-0000-4000-8000-000000000001";
	const fetch = vi.fn(async (request: Request) => {
		expect(request.headers.get("Ploy-Analytics-Context")).toBe(context);
		expect(request.headers.get("X-Ploy-Analytics-Context")).toBeNull();
		expect(request.headers.get("X-Ploy-Trusted-Internal")).toBeNull();
		expect(request.headers.get("X-Ploy-Host")).toBeNull();
		return new Response("ok");
	});
	await publicIngress.fetch(
		new Request("https://example.com/api", {
			headers: {
				"Ploy-Analytics-Context": context,
				"X-Ploy-Analytics-Context": context,
				"X-Ploy-Trusted-Internal": "true",
				"X-Ploy-Host": "forged.example",
			},
		}),
		{ core: { fetch } },
	);
	expect(fetch).toHaveBeenCalledOnce();
});
