import { beforeEach, describe, expect, it, vi } from "vitest";

const publishRequestLogEntry = vi.fn();
const resolveDeploymentId = vi.fn();

vi.mock("@/services/deployment-resolver.js", () => ({
	resolveDeploymentId,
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
		resolveDeploymentId.mockResolvedValue("deployment_123");
		publishRequestLogEntry.mockResolvedValue(undefined);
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
