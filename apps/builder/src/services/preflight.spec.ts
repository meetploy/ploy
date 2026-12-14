import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setBuildLogSink } from "@/utils/add-log-entry.js";

import {
	DeploymentPreflightError,
	requestDeploymentPreflight,
	verifyDeploymentStarts,
} from "./preflight.js";

vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const target = { projectId: "project", deploymentId: "deployment" };
const url = "http://handler:8082";

function answer(status: number, body: unknown): Response {
	return Response.json(body, { status });
}

describe("requestDeploymentPreflight", () => {
	it("posts the deployment to the handler's preflight endpoint", async () => {
		const fetch = vi.fn(async () => answer(200, { outcome: "started" }));

		const verdict = await requestDeploymentPreflight(`${url}/`, target, {
			fetch,
		});

		expect(verdict).toEqual({ kind: "started" });
		expect(fetch).toHaveBeenCalledWith(
			"http://handler:8082/preflight",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify(target),
				signal: expect.any(AbortSignal),
			}),
		);
	});

	it("passes on a skipped deployment", async () => {
		const verdict = await requestDeploymentPreflight(url, target, {
			fetch: async () => answer(200, { outcome: "skipped" }),
		});

		expect(verdict).toEqual({ kind: "skipped" });
	});

	it("fails on a definitive startup failure without retrying", async () => {
		const fetch = vi.fn(async () =>
			answer(422, { outcome: "startup_failed", error: "Uncaught Error: boom" }),
		);

		const verdict = await requestDeploymentPreflight(url, target, { fetch });

		expect(verdict).toEqual({ kind: "failed", error: "Uncaught Error: boom" });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("retries an unreachable handler and 5xx answers, then succeeds", async () => {
		const fetch = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("fetch failed"))
			.mockResolvedValueOnce(answer(503, { outcome: "unavailable" }))
			.mockResolvedValueOnce(answer(200, { outcome: "started" }));

		const verdict = await requestDeploymentPreflight(url, target, {
			fetch,
			retryDelayMs: 0,
		});

		expect(verdict).toEqual({ kind: "started" });
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it("gives up as unverified after the last attempt", async () => {
		const fetch = vi.fn(async () => answer(502, "Bad Gateway"));

		const verdict = await requestDeploymentPreflight(url, target, {
			fetch,
			attempts: 2,
			retryDelayMs: 0,
		});

		expect(verdict).toEqual({
			kind: "unverified",
			reason: "the handler answered 502",
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("treats a 422 without a startup failure body as unverified", async () => {
		const verdict = await requestDeploymentPreflight(url, target, {
			fetch: async () => new Response("Unprocessable", { status: 422 }),
		});

		expect(verdict.kind).toBe("unverified");
	});

	it("does not retry a timeout or a 4xx", async () => {
		const timeout = vi.fn(async () => {
			throw new DOMException("timed out", "TimeoutError");
		});
		const notFound = vi.fn(async () =>
			answer(404, { outcome: "not_found", error: "Deployment not found" }),
		);

		expect(
			await requestDeploymentPreflight(url, target, {
				fetch: timeout,
				timeoutMs: 5_000,
			}),
		).toEqual({
			kind: "unverified",
			reason: "the handler did not answer within 5s",
		});
		expect(
			await requestDeploymentPreflight(url, target, { fetch: notFound }),
		).toEqual({
			kind: "unverified",
			reason: "the handler answered 404 (Deployment not found)",
		});
		expect(timeout).toHaveBeenCalledTimes(1);
		expect(notFound).toHaveBeenCalledTimes(1);
	});
});

describe("verifyDeploymentStarts", () => {
	const log: { level: string; message: string }[] = [];

	beforeEach(() => {
		log.length = 0;
		setBuildLogSink((_deploymentId, level, message) => {
			log.push({ level, message });
		});
	});

	afterEach(() => {
		setBuildLogSink(() => undefined);
		delete process.env.HANDLER_PREFLIGHT_URL;
	});

	it("is off without a preflight URL", async () => {
		const fetch = vi.fn();

		await verifyDeploymentStarts(target, { fetch });

		expect(fetch).not.toHaveBeenCalled();
		expect(log).toEqual([]);
	});

	it("uses HANDLER_PREFLIGHT_URL and logs a started deployment", async () => {
		process.env.HANDLER_PREFLIGHT_URL = url;
		const fetch = vi.fn(async () => answer(200, { outcome: "started" }));

		await verifyDeploymentStarts(target, { fetch });

		expect(fetch).toHaveBeenCalledWith(
			"http://handler:8082/preflight",
			expect.anything(),
		);
		expect(log.at(-1)).toEqual({
			level: "info",
			message: "Deployment started successfully.",
		});
	});

	it("throws the startup error so the deployment fails", async () => {
		const failure = await verifyDeploymentStarts(target, {
			url,
			fetch: async () =>
				answer(422, {
					outcome: "startup_failed",
					error: "Uncaught Error: missing DATABASE_URL",
				}),
		}).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(DeploymentPreflightError);
		expect((failure as Error).message).toContain(
			"Uncaught Error: missing DATABASE_URL",
		);
		expect((failure as Error).message).toContain(
			"the previous deployment keeps serving traffic",
		);
	});

	it("warns and continues when the check cannot run", async () => {
		await verifyDeploymentStarts(target, {
			url,
			fetch: async () => {
				throw new TypeError("fetch failed: connect ECONNREFUSED 10.0.0.1:8082");
			},
			attempts: 1,
		});

		expect(log.at(-1)).toEqual({
			level: "warning",
			message:
				"Could not verify that the deployment starts: the handler is unreachable. Deploying without the check.",
		});
	});
});
