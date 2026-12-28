import { beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

const publishRequestLogEntry = vi.fn();
const resolveHostRequestLogs = vi.fn();
const SCOPE = {
	projectId: "project_1",
	organizationId: "organization_1",
	deploymentId: "deployment_123",
	keepsRequestLogs: true,
};
const recordAnalyticsRequestLink = vi.fn();
const findDeployment = vi.fn();

vi.mock("@meetploy/tools/analytics-identity", () => ({
	recordAnalyticsRequestLink,
}));

vi.mock("@meetploy/db", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...(actual as object),
		db: { query: { deployment: { findFirst: findDeployment } } },
	};
});

vi.mock("@/services/deployment-resolver.js", () => ({
	resolveHostRequestLogs,
}));

vi.mock("@meetploy/cache", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...(actual as object),
		publishRequestLogEntry,
	};
});

async function ingest(body: Record<string, unknown>): Promise<unknown> {
	const { requestsRoutes } = await import("./ingest.js");
	const response = await requestsRoutes.request("/ingest", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			id: "log_1",
			createdAt: "2026-10-29T00:00:00.000Z",
			url: "https://example.ploy.dev/",
			method: "GET",
			clientIp: "203.0.113.1",
			...body,
		}),
	});
	expect(response.status).toBe(200);
	return publishRequestLogEntry.mock.calls[0]?.[0];
}

describe("request log ingestion", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resolveHostRequestLogs.mockResolvedValue(SCOPE);
		publishRequestLogEntry.mockResolvedValue(undefined);
		findDeployment.mockResolvedValue({ projectId: "project_1" });
		recordAnalyticsRequestLink.mockResolvedValue(true);
	});

	it("links a consented analytics context after publishing without storing it", async () => {
		const context = "4f8b7c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e";
		const entry = await ingest({
			headers: { "Ploy-Analytics-Context": context, "user-agent": "UA" },
			userAgent: "UA",
		});

		expect((entry as { headers: object }).headers).toEqual({
			"user-agent": "UA",
		});
		expect(findDeployment).toHaveBeenCalledWith({
			where: { id: "deployment_123" },
			columns: { projectId: true },
		});
		expect(recordAnalyticsRequestLink).toHaveBeenCalledWith(
			"project_1",
			"log_1",
			context,
		);
		expect(publishRequestLogEntry.mock.invocationCallOrder[0]).toBeLessThan(
			recordAnalyticsRequestLink.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("ignores reserved, malformed or missing analytics context headers", async () => {
		await ingest({
			headers: {
				"x-ploy-analytics-context": "4f8b7c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e",
			},
		});
		await ingest({ headers: { "ploy-analytics-context": "not-a-uuid" } });
		await ingest({});

		expect(findDeployment).not.toHaveBeenCalled();
		expect(recordAnalyticsRequestLink).not.toHaveBeenCalled();
	});

	it("keeps the request log when linking fails", async () => {
		recordAnalyticsRequestLink.mockRejectedValue(new Error("db down"));
		const entry = await ingest({
			headers: {
				"ploy-analytics-context": "4f8b7c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e",
			},
		});

		expect(entry).toMatchObject({ id: "log_1" });
	});

	it("stores only the user agent from the request headers", async () => {
		const entry = await ingest({
			headers: {
				"user-agent": "Mozilla/5.0",
				"api-key": "secret",
				"x-forwarded-for": "203.0.113.1",
			},
			userAgent: "Mozilla/5.0",
		});

		expect(entry).toMatchObject({ deploymentId: "deployment_123" });
		expect((entry as { headers: object }).headers).toEqual({
			"user-agent": "Mozilla/5.0",
		});
	});

	it("stores no headers when the request has no user agent", async () => {
		const entry = await ingest({ headers: { accept: "*/*" } });

		expect((entry as { headers: object }).headers).toEqual({});
	});
});

// What a handler sends that does not redact anything yet.
describe("request log ingestion from an older handler", () => {
	const SECRET = "hunter2";
	const address = `https://user:${SECRET}@example.ploy.dev//login?email=${SECRET}&page=2&projectkey=${SECRET}`;

	beforeEach(() => {
		vi.clearAllMocks();
		resolveHostRequestLogs.mockResolvedValue(SCOPE);
		publishRequestLogEntry.mockResolvedValue(undefined);
	});

	it("stores no value of a sensitive parameter", async () => {
		const entry = await ingest({
			url: address,
			origin: `${address}#${SECRET}`,
			headers: { referer: address },
			userAgent: "UA",
		});

		expect(JSON.stringify(entry)).not.toContain(SECRET);
		const path = "//login?email=REDACTED&page=2&projectkey=REDACTED";
		expect(entry).toMatchObject({
			deploymentId: "deployment_123",
			path,
			url: `https://example.ploy.dev${path}`,
			origin: "https://example.ploy.dev//login",
		});
		expect(resolveHostRequestLogs).toHaveBeenCalledWith("example.ploy.dev");
	});

	it.each([
		["/callback?code=hunter2&state=s1", "/callback?code=REDACTED&state=s1"],
		[
			"/verify-email?email=hunter2&code=hunter2",
			"/verify-email?email=REDACTED&code=REDACTED",
		],
	])("hides email and code in %s", async (sent, stored) => {
		expect(
			await ingest({
				url: `https://example.ploy.dev${sent}`,
				origin: `https://example.ploy.dev${sent}`,
			}),
		).toMatchObject({
			path: stored,
			url: `https://example.ploy.dev${stored}`,
			origin: `https://example.ploy.dev${stored.split("?")[0]}`,
		});
	});

	it("leaves everything else as it was", async () => {
		const url = "https://example.ploy.dev/a.css?q=a%20b+c&sort=-x&bad=%zz";
		expect(
			await ingest({ url, origin: "https://other.example.test" }),
		).toMatchObject({
			url,
			path: "/a.css?q=a%20b+c&sort=-x&bad=%zz",
			origin: "https://other.example.test",
			responseContentType: "text/css",
		});
	});

	it("does not log a value when the request cannot be stored", async () => {
		const log = vi.spyOn(logger, "error").mockReturnValue(undefined);
		resolveHostRequestLogs.mockRejectedValue(new Error("db down"));
		const { requestsRoutes } = await import("./ingest.js");
		const response = await requestsRoutes.request("/ingest", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "log_1",
				createdAt: "2026-10-29T00:00:00.000Z",
				url: address,
				method: "GET",
			}),
		});

		expect(response.status).toBe(500);
		expect(log).toHaveBeenCalledOnce();
		expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
		log.mockRestore();
	});
});
