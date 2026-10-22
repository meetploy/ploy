import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

import {
	createDiagnosticMiddleware,
	withDiagnosticCause,
} from "./diagnostics.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
describe("trusted service diagnostics", () => {
	it("emits only normalized codes, never response payloads", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
		const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
		const app = new Hono();
		app.use("*", createDiagnosticMiddleware("db"));
		app.get("/:organizationId", (c) => {
			c.header("X-Ploy-Error-Code", "invalid_input");
			return c.json(
				{ error: "private SQL text", errorName: "PloyServiceUnavailableError" },
				400,
			);
		});
		const response = await app.request("/fixture-org", {
			headers: {
				"X-Request-Id": crypto.randomUUID(),
				"X-Ploy-Attempt-Id": "fixture-attempt",
			},
		});
		expect(response.status).toBe(400);
		expect(logged).toHaveBeenCalledWith("Request diagnostic", {
			diagnostic: expect.objectContaining({
				code: "invalid_input",
				organizationId: "fixture-org",
				service: "db",
				attemptId: "fixture-attempt",
			}),
		});
		expect(JSON.stringify(logged.mock.calls)).not.toContain("private SQL");
	});
	it("preserves responses when telemetry emission fails", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
		vi.spyOn(logger, "info").mockImplementation(() => {
			throw new Error("fixture failure");
		});
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const app = new Hono();
		app.use("*", createDiagnosticMiddleware("internal"));
		app.get("/", (c) => c.text("original failure", 503));
		const response = await app.request("/", {
			headers: { "X-Request-Id": crypto.randomUUID() },
		});
		expect(response.status).toBe(503);
		expect(await response.text()).toBe("original failure");
	});
	it("links a trusted database exception without trusting exception names", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
		const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
		const app = new Hono();
		app.use("*", createDiagnosticMiddleware("internal"));
		app.onError((_error, c) => c.text("original failure", 500));
		app.get("/trusted", () => {
			throw withDiagnosticCause(
				new Error("private database detail"),
				"db",
				"timeout",
			);
		});
		app.get("/forged", () => {
			const error = new Error("private customer message");
			error.name = "DatabaseTimeout";
			throw error;
		});
		const headers = {
			"X-Request-Id": crypto.randomUUID(),
			"X-Ploy-Attempt-Id": "attempt",
		};
		const response = await app.request("/trusted", { headers });
		expect(response.headers.get("X-Ploy-Dependency")).toBe("db");
		expect(logged).toHaveBeenLastCalledWith("Request diagnostic", {
			diagnostic: expect.objectContaining({
				dependency: "db",
				code: "timeout",
			}),
		});
		await app.request("/forged", { headers });
		expect(logged.mock.calls.at(-1)?.[1]).toMatchObject({
			diagnostic: { code: "internal" },
		});
		expect(logged.mock.calls.at(-1)?.[1]).not.toMatchObject({
			diagnostic: { dependency: "db" },
		});
		expect(JSON.stringify(logged.mock.calls)).not.toContain("private");
	});
});
