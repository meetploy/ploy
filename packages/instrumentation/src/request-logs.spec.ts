import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { decideRequestLogs, logger, requestLogMode } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import { runBackgroundTask, runProjectWork } from "./background-task.js";
import {
	createDiagnosticMiddleware,
	createUndecidedRequestMiddleware,
	initialRequestLogs,
} from "./diagnostics.js";
import { createTracingMiddleware } from "./middleware.js";

// A service as they are all built, with real spans.

const exporter = new InMemorySpanExporter();
const app = new Hono();
app.use(
	"*",
	createDiagnosticMiddleware("internal", { undecidedPaths: ["/lookup/"] }),
);
app.use("*", createTracingMiddleware({ serviceName: "fixture" }));

/** A span as the Redis and Postgres instrumentation makes them. */
function query(): void {
	trace
		.getTracer("fixture")
		.startSpan("redis get", { attributes: { key: "limit:203.0.113.77" } })
		.end();
}

app.get("/runtime/:projectId", (c) => {
	query();
	return c.text("failed", 503);
});
app.get("/lookup/:setting", (c) => {
	query();
	const setting = c.req.param("setting");
	if (setting === "off" || setting === "full") {
		decideRequestLogs(setting);
	}
	return setting === "unknown-host"
		? c.text("not found", 404)
		: c.text("failed", 503);
});

const requestId = "338384dc-f3ce-4356-af5d-d967191aab5c";
const visit = async (path: string, headers: Record<string, string> = {}) =>
	await app.request(path, {
		headers: { "X-Request-Id": requestId, ...headers },
	});

const sdk = new NodeSDK({
	spanProcessors: [new SimpleSpanProcessor(exporter)],
	instrumentations: [],
	autoDetectResources: false,
});
beforeAll(() => sdk.start());
afterAll(async () => await sdk.shutdown());

const diagnostics = vi.fn();
beforeEach(() => {
	vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
	vi.spyOn(logger, "info").mockImplementation(diagnostics);
	diagnostics.mockClear();
	exporter.reset();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const spans = () => exporter.getFinishedSpans().map((span) => span.name);

describe("a request of a project with request logs off", () => {
	it("leaves neither a span nor a diagnostic event", async () => {
		const response = await visit("/runtime/project", {
			[REQUEST_LOGS_HEADER]: "off",
		});
		expect(response.status).toBe(503);
		expect(spans()).toEqual([]);
		expect(diagnostics).not.toHaveBeenCalled();
		expect(response.headers.has("X-Ploy-Cause-Event-Id")).toBe(false);
	});

	it("leaves neither if only the lookup finds out", async () => {
		await visit("/lookup/off");
		expect(spans()).toEqual([]);
		expect(diagnostics).not.toHaveBeenCalled();
	});

	it("leaves neither if the lookup fails before it finds out", async () => {
		await visit("/lookup/failed");
		expect(spans()).toEqual([]);
		expect(diagnostics).not.toHaveBeenCalled();
	});
});

describe("other requests", () => {
	it("are traced and reported as before", async () => {
		await visit("/runtime/project");
		expect(spans()).toEqual(["redis get", "GET /runtime/:projectId"]);
		expect(diagnostics).toHaveBeenCalledWith("Request diagnostic", {
			diagnostic: expect.objectContaining({ requestId, status: 503 }),
		});
	});

	it("are reported once the lookup says so, but a lookup is never traced", async () => {
		await visit("/lookup/full");
		expect(spans()).toEqual([]);
		expect(diagnostics).toHaveBeenCalledOnce();
	});
});

describe("a service that others can call", () => {
	const options = { undecidedPaths: ["/ai/"], isPublic: true } as const;
	const api = new Hono();
	api.use("*", createUndecidedRequestMiddleware(options));
	api.use("*", createTracingMiddleware({ serviceName: "fixture" }));
	api.get("/ai/:setting", (c) => {
		query();
		logger.warn("AI route rejected", { projectId: "project-of-the-app" });
		const setting = c.req.param("setting");
		if (setting === "off" || setting === "full") {
			decideRequestLogs(setting);
		}
		return c.text("", setting === "failed" ? 503 : 404);
	});
	api.get("/projects", (c) => {
		query();
		return c.text(requestLogMode());
	});

	const lines: unknown[][] = [];
	beforeEach(() => {
		const { unbound } = logger as unknown as {
			unbound: { warn: (...args: unknown[]) => void };
		};
		vi.spyOn(unbound, "warn").mockImplementation((...args) => {
			lines.push(args);
		});
		lines.length = 0;
	});

	it("does not let a caller hide with the header", async () => {
		const response = await api.request("/projects", {
			headers: { [REQUEST_LOGS_HEADER]: "off" },
		});
		expect(await response.text()).toBe("full");
		expect(spans()).toEqual(["redis get", "GET /projects"]);
		await api.request("/ai/full", {
			headers: { [REQUEST_LOGS_HEADER]: "off" },
		});
		expect(JSON.stringify(lines)).toContain("project-of-the-app");
		for (const [path, mode] of [
			["/projects", "full"],
			["/ai/v1/messages", "undecided"],
		]) {
			expect(initialRequestLogs(path, "off", options)).toBe(mode);
		}
	});

	it.each([
		["off", false],
		["failed", false],
		["full", true],
		["unknown-token", true],
	])("names a request to a lookup only if it may (%s)", async (path, named) => {
		await api.request(`/ai/${path}`);
		expect(spans()).toEqual([]);
		expect(lines).toHaveLength(1);
		expect(JSON.stringify(lines).includes("project-of-the-app")).toBe(named);
	});
});

describe("work a background task finds for a project", () => {
	const poll = async (requestLogsOff: boolean) =>
		await runBackgroundTask({ serviceName: "fixture", action: "poll" }, () =>
			runProjectWork(requestLogsOff, async () => {
				await Promise.resolve();
				query();
				return requestLogMode();
			}),
		);

	it("leaves only the span of the task with request logs off", async () => {
		expect(await poll(true)).toBe("off");
		expect(spans()).toEqual(["poll"]);
	});

	it("is traced as before with request logs full", async () => {
		expect(await poll(false)).toBe("full");
		expect(spans()).toEqual(["redis get", "poll"]);
	});
});
