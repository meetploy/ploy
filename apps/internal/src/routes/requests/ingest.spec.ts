import { beforeEach, describe, expect, it, vi } from "vitest";

const publishRequestLogEntry = vi.fn();
const resolveDeploymentId = vi.fn();
const trackPageview = vi.fn();

vi.mock("@/services/deployment-resolver.js", () => ({
	resolveDeploymentId,
}));

vi.mock("@/services/visitor-identity.js", () => ({
	trackPageview,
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
		trackPageview.mockResolvedValue({
			visitorHash: "hash",
			newVisitor: true,
			sessionPageview: 1,
		});
	});

	const browser = {
		"user-agent": "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
		"accept-language": "en",
		"sec-fetch-dest": "document",
		"sec-fetch-mode": "navigate",
	};

	it("identifies the visitor and session of a pageview", async () => {
		const entry = await ingest({
			headers: browser,
			userAgent: browser["user-agent"],
			statusCode: 200,
			responseContentType: "text/html; charset=utf-8",
			eventTimestamp: Date.parse("2026-10-29T00:00:01.000Z"),
		});

		expect(trackPageview).toHaveBeenCalledWith({
			host: "example.ploy.dev",
			ip: "203.0.113.1",
			userAgent: browser["user-agent"],
			timestamp: new Date("2026-10-29T00:00:01.000Z"),
		});
		expect(entry).toMatchObject({
			isPageview: true,
			visitorHash: "hash",
			newVisitor: true,
			sessionPageview: 1,
		});
	});

	it("keeps other traffic out of visitors and sessions", async () => {
		const entry = await ingest({
			url: "https://example.ploy.dev/api/items",
			headers: {
				...browser,
				"sec-fetch-dest": "empty",
				"sec-fetch-mode": "cors",
			},
			userAgent: browser["user-agent"],
			statusCode: 200,
			responseContentType: "application/json",
		});

		expect(trackPageview).not.toHaveBeenCalled();
		expect(entry).toMatchObject({ isPageview: false });
		expect(entry).not.toHaveProperty("visitorHash", expect.anything());
	});

	it("keeps the pageview when visitor tracking fails", async () => {
		trackPageview.mockRejectedValue(new Error("redis down"));
		const entry = await ingest({
			headers: browser,
			userAgent: browser["user-agent"],
			statusCode: 200,
			responseContentType: "text/html",
		});

		expect(entry).toMatchObject({ isPageview: true, newVisitor: undefined });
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
