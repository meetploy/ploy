/* eslint-disable @typescript-eslint/unbound-method */
import { SpanKind, trace } from "@opentelemetry/api";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTracingMiddleware } from "./middleware.js";

import type { Span, Tracer } from "@opentelemetry/api";

vi.mock("@meetploy/logger", () => ({
	requestLogMode: () => "full",
	logger: { error: vi.fn() },
}));

describe("createTracingMiddleware", () => {
	let app: Hono;
	let mockTracer: Tracer;
	let mockSpan: Span;

	beforeEach(() => {
		mockSpan = {
			spanContext: vi.fn().mockReturnValue({
				traceId: "test-trace-id",
				spanId: "1234567890abcdef",
				traceFlags: 1,
			}),
			setAttributes: vi.fn(),
			setStatus: vi.fn(),
			recordException: vi.fn(),
			end: vi.fn(),
		} as unknown as Span;
		mockTracer = {
			startActiveSpan: vi
				.fn()
				.mockImplementation(
					(
						_name: string,
						_options: unknown,
						_parent: unknown,
						fn: (span: Span) => unknown,
					) => fn(mockSpan),
				),
		} as unknown as Tracer;
		vi.spyOn(trace, "getTracer").mockReturnValue(mockTracer);

		app = new Hono();
		app.use(
			"*",
			createTracingMiddleware({
				serviceName: "test-service",
				ignoredPaths: ["/livez"],
			}),
		);
		app.get("/users/:id", (c) => c.json({ id: c.req.param("id") }));
		app.get("/livez", (c) => c.json({ status: "ok" }));
	});

	afterEach(() => vi.restoreAllMocks());

	it("uses the bounded route template and safe HTTP attributes", async () => {
		const response = await app.request("/users/private-id?token=secret");

		expect(response.status).toBe(200);
		expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
			"GET /users/:id",
			{
				kind: SpanKind.SERVER,
				attributes: {
					"http.method": "GET",
					"http.route": "/users/:id",
				},
			},
			expect.anything(),
			expect.any(Function),
		);
		expect(response.headers.get("x-trace-id")).toBe("test-trace-id");
	});

	it("does not create spans for health probes", async () => {
		const response = await app.request("/livez");

		expect(response.status).toBe(200);
		expect(mockTracer.startActiveSpan).not.toHaveBeenCalled();
	});
});
