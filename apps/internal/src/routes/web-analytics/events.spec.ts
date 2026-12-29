import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { webAnalyticsRoutes } from "./events.js";

const mocks = vi.hoisted(() => ({ ingest: vi.fn(), setting: vi.fn() }));

vi.mock("@/redis.js", () => ({ redisClient: { name: "edge-redis" } }));
vi.mock("@/services/deployment-resolver.js", () => ({
	resolveDeploymentRequestLogs: mocks.setting,
}));
vi.mock("@meetploy/tools/web-analytics", () => ({
	ingestWebAnalyticsBeacon: mocks.ingest,
}));

const app = new Hono();
app.route("/web-analytics", webAnalyticsRoutes);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: "error" }, 500),
);

const valid = {
	projectId: "project-1",
	deploymentId: "deployment-1",
	host: "shop.example.test",
	clientIp: "198.51.100.1",
	userAgent: "Mozilla/5.0",
	beacon: { v: 1 },
};

function post(body: string) {
	return app.request("/web-analytics/events", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
}

beforeEach(() => {
	mocks.ingest.mockReset().mockResolvedValue("accepted");
	mocks.setting.mockReset().mockResolvedValue({ keepsRequestLogs: true });
});

describe("internal web analytics ingestion", () => {
	it("passes the handler's trusted envelope to ingestion", async () => {
		const response = await post(JSON.stringify(valid));
		expect(await response.json()).toEqual({ outcome: "accepted" });
		expect(mocks.ingest).toHaveBeenCalledWith({ name: "edge-redis" }, valid);
	});

	it("takes no visit of a project whose request logs are off", async () => {
		mocks.setting.mockResolvedValue({ keepsRequestLogs: false });
		const response = await post(JSON.stringify(valid));
		expect(await response.json()).toEqual({ outcome: "disabled" });
		expect(mocks.setting).toHaveBeenCalledWith("deployment-1");
		expect(mocks.ingest).not.toHaveBeenCalled();
	});

	it.each([
		["malformed JSON", "{"],
		["unknown fields", JSON.stringify({ ...valid, organizationId: "org" })],
		["bad scope ids", JSON.stringify({ ...valid, projectId: "../other" })],
		["uppercase host", JSON.stringify({ ...valid, host: "Shop.Test" })],
	])("rejects %s", async (_name, body) => {
		expect((await post(body)).status).toBe(400);
		expect(mocks.ingest).not.toHaveBeenCalled();
	});

	it("bounds the body size", async () => {
		const response = await post(
			JSON.stringify({ ...valid, beacon: { pad: "x".repeat(8192) } }),
		);
		expect(response.status).toBe(413);
	});
});
