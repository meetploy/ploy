import { Hono } from "hono";
import { describe, expect, test } from "vitest";

import { requestPerformanceMiddleware } from "./performance.js";

describe("request performance middleware", () => {
	test("reports application duration through Server-Timing", async () => {
		const app = new Hono();
		app.use("*", requestPerformanceMiddleware);
		app.get("/", (c) => c.text("ok"));

		const response = await app.request("http://localhost/");

		expect(response.headers.get("Server-Timing")).toMatch(/^app;dur=\d+\.\d$/);
	});
});
