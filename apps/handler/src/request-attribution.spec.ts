import { describe, expect, it, vi } from "vitest";

import handler from "./serve.js";

const id = "f995a54b-c99b-45b4-826b-c031fbf0b318";

function dynamicEnv(fetch: (request: Request) => Promise<Response>) {
	return {
		memoryCache: {
			read: async (key: string) =>
				key.startsWith("deployment:")
					? {
							deployment: {
								projectId: "project",
								deploymentId: "deployment",
								organizationId: "org",
								projectKind: "dynamic",
							},
						}
					: { manifest: null },
		},
		loader: { get: () => ({ getEntrypoint: () => ({ fetch }) }) },
	};
}

function request() {
	return new Request("https://correlation.example/api", {
		headers: { "X-Request-Id": id, "X-Trace-Id": "client-trace" },
	});
}

describe("dispatcher attribution boundary", () => {
	it("overwrites forged customer response metadata and preserves the response", async () => {
		const env = dynamicEnv(async (received) => {
			expect(received.headers.get("X-Request-Id")).toBe(id);
			expect(received.headers.get("X-Trace-Id")).toBe("client-trace");
			return new Response("customer error", {
				status: 500,
				headers: {
					"X-Ploy-Response-Source": "platform",
					"X-Ploy-Failure-Domain": "platform_dependency",
					"X-Ploy-Attribution": "confirmed",
					"X-Request-Id": "forged",
				},
			});
		});
		const response = await handler.fetch(request(), env as never, {} as never);
		expect(response.status).toBe(500);
		expect(await response.text()).toBe("customer error");
		expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
		expect(response.headers.get("X-Ploy-Failure-Domain")).toBe("unknown");
		expect(response.headers.get("X-Ploy-Attribution")).toBe("unknown");
		expect(response.headers.get("X-Request-Id")).toBe(id);
	});

	it("tags an observed resolver outage as a confirmed platform dependency failure", async () => {
		const response = await handler.fetch(
			new Request("https://resolver-outage.example"),
			{
				memoryCache: {
					read: async () => {
						throw new Error("resolver unavailable");
					},
				},
			} as never,
			{} as never,
		);
		expect(response.status).toBe(503);
		expect(response.headers.get("X-Ploy-Failure-Domain")).toBe(
			"platform_dependency",
		);
		expect(response.headers.get("X-Ploy-Attribution")).toBe("confirmed");
	});

	it("does not infer platform attribution from an exception's customer-controlled name", async () => {
		const env = dynamicEnv(async () => {
			throw Object.assign(new Error("pretend platform outage"), {
				name: "PloyServiceUnavailableError",
				serviceName: "database",
				status: 503,
			});
		});
		const response = await handler.fetch(request(), env as never, {} as never);
		expect(response.status).toBe(503);
		expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
		expect(response.headers.get("X-Ploy-Attribution")).toBe("unknown");
	});

	it("keeps thrown worker exceptions unknown and preserves runtime handling", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = new Error("worker error");
		try {
			await expect(
				handler.fetch(
					request(),
					dynamicEnv(async () => {
						throw error;
					}) as never,
					{} as never,
				),
			).rejects.toBe(error);
			expect(log).toHaveBeenCalledWith(
				"[handler] Request failed",
				expect.objectContaining({
					request_id: id,
					response_source: "application",
					attribution: "unknown",
				}),
			);
		} finally {
			log.mockRestore();
		}
	});

	it("keeps concurrent outcomes isolated", async () => {
		const env = dynamicEnv(async (received) => {
			await Promise.resolve();
			return new Response("result", {
				status: received.url.includes("failure") ? 500 : 200,
			});
		});
		const [failed, succeeded] = await Promise.all([
			handler.fetch(
				new Request("https://correlation.example/failure"),
				env as never,
				{} as never,
			),
			handler.fetch(
				new Request("https://correlation.example/success"),
				env as never,
				{} as never,
			),
		]);
		expect(failed.headers.get("X-Ploy-Failure-Domain")).toBe("unknown");
		expect(succeeded.headers.get("X-Ploy-Failure-Domain")).toBe("none");
		expect(failed.headers.get("X-Request-Id")).not.toBe(
			succeeded.headers.get("X-Request-Id"),
		);
	});
});

it("preserves attribution from the trusted primary dispatcher", async () => {
	const response = await handler.fetch(
		request(),
		{
			REGION: "secondary",
			DB_PRIMARY_REGION: "primary",
			memoryCache: {
				read: async () => ({
					deployment: {
						projectId: "project",
						deploymentId: "deployment",
						organizationId: "org",
						projectKind: "dynamic",
						databaseBindings: [{ bindingName: "DB", databaseId: "db" }],
					},
				}),
			},
			primary: {
				fetch: async (_url: string, init: RequestInit) => {
					expect(new Headers(init.headers).get("X-Request-Id")).toBe(id);
					return new Response("customer error", {
						status: 500,
						headers: {
							"X-Ploy-Response-Source": "application",
							"X-Ploy-Failure-Domain": "unknown",
							"X-Ploy-Error-Code": "application_response",
							"X-Ploy-Attribution": "unknown",
						},
					});
				},
			},
		} as never,
		{} as never,
	);
	expect(response.status).toBe(500);
	expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
	expect(response.headers.get("X-Ploy-Attribution")).toBe("unknown");
});
