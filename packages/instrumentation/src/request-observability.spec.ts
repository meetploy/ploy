import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

import { createRequestObservabilityMiddleware } from "./request-observability.js";

vi.mock("@meetploy/db", () => ({
	pool: { totalCount: 10, idleCount: 0, waitingCount: 3 },
	withQueryTags: (_tags: unknown, fn: () => unknown) => fn(),
}));

vi.mock("@meetploy/logger", () => ({
	logger: { warn: vi.fn() },
}));

function createApp(slowRequestThresholdMs: number, status: 200 | 500) {
	const app = new Hono();
	app.use(createRequestObservabilityMiddleware({ slowRequestThresholdMs }));
	app.get("/", (c) => c.text("ok", status));
	return app;
}

describe("createRequestObservabilityMiddleware", () => {
	beforeEach(() => {
		vi.mocked(logger.warn).mockClear();
	});

	it("does not warn on a fast successful request with waiting pool clients", async () => {
		await createApp(60_000, 200).request("/");
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it("warns on a slow request", async () => {
		await createApp(0, 200).request("/");
		expect(logger.warn).toHaveBeenCalledWith(
			"Slow or failed application request",
			expect.objectContaining({ status: 200, poolWaitingStart: 3 }),
		);
	});

	it("warns on a failed request", async () => {
		await createApp(60_000, 500).request("/");
		expect(logger.warn).toHaveBeenCalledWith(
			"Slow or failed application request",
			expect.objectContaining({ status: 500 }),
		);
	});
});

it("correlates failed internal requests without replacing the incoming trace", async () => {
	const id = "78213a57-9312-483c-bb62-52432fb9cc9b";
	const response = await createApp(60_000, 500).request("/", {
		headers: { "X-Request-Id": id, "X-Trace-Id": "client-trace" },
	});
	expect(response.headers.get("X-Request-Id")).toBe(id);
	expect(logger.warn).toHaveBeenCalledWith(
		"Slow or failed application request",
		expect.objectContaining({ request_id: id, status: 500 }),
	);
});
