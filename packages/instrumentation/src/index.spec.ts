import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { describe, expect, it, vi, beforeEach } from "vitest";

// Import after mocking (Vitest hoists vi.mock)
import { initializeInstrumentation, shutdownInstrumentation } from "./index.js";
import * as platformMetrics from "./platform-metrics.js";

import type { IncomingMessage } from "node:http";

// Mock the logger and OpenTelemetry modules
vi.mock("@meetploy/logger", () => ({
	createLogger: () => ({
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	}),
	createThrottledErrorLogger: () => ({ fail: vi.fn(), recover: vi.fn() }),
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		trace: vi.fn(),
	},
}));

vi.mock("@opentelemetry/auto-instrumentations-node", { spy: true });

vi.mock("@opentelemetry/sdk-node", () => ({
	NodeSDK: class MockNodeSDK {
		public start() {
			return Promise.resolve();
		}
		public shutdown() {
			return Promise.resolve();
		}
	},
}));

vi.mock("@google-cloud/opentelemetry-cloud-trace-exporter", () => ({
	// eslint-disable-next-line @typescript-eslint/no-extraneous-class
	TraceExporter: class MockTraceExporter {},
}));

vi.mock("@google-cloud/opentelemetry-cloud-trace-propagator", () => ({
	// eslint-disable-next-line @typescript-eslint/no-extraneous-class
	CloudPropagator: class MockCloudPropagator {},
}));
describe("instrumentation metrics lifecycle", () => {
	it("starts the collector without changing the SDK return contract", async () => {
		const start = vi
			.spyOn(platformMetrics, "startPlatformMetrics")
			.mockResolvedValue();
		const sdk = initializeInstrumentation({ serviceName: "test" });
		expect(start).toHaveBeenCalledOnce();
		expect(sdk.shutdown).toBeTypeOf("function");
		start.mockRestore();
		await shutdownInstrumentation(sdk);
	});

	it("always stops the collector even when tracing shutdown fails", async () => {
		const sdk = initializeInstrumentation({ serviceName: "test" });
		const stop = vi
			.spyOn(platformMetrics, "stopPlatformMetrics")
			.mockResolvedValue();
		vi.spyOn(sdk, "shutdown").mockRejectedValue(new Error("export failed"));
		await expect(shutdownInstrumentation(sdk)).resolves.toBeUndefined();
		expect(stop).toHaveBeenCalledOnce();
		stop.mockRestore();
	});
});

vi.mock("@opentelemetry/sdk-trace-base", async () => {
	const actual = await vi.importActual("@opentelemetry/sdk-trace-base");
	return {
		...actual,
		BatchSpanProcessor: class MockBatchSpanProcessor {
			public forceFlush() {
				return Promise.resolve();
			}
		},
	};
});

describe("initializeInstrumentation", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Reset environment variables
		delete process.env.OTEL_SAMPLE_RATE;
		delete process.env.GOOGLE_CLOUD_PROJECT;
	});

	it("should initialize instrumentation successfully", () => {
		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("never starts the span of a request that must not be recorded", () => {
		const configure = vi.mocked(getNodeAutoInstrumentations);
		const start = (requestLogs?: { undecidedPaths: string[] }) => {
			initializeInstrumentation({ serviceName: "test-service", requestLogs });
			const ignore =
				configure.mock.lastCall?.[0]?.["@opentelemetry/instrumentation-http"]
					?.ignoreIncomingRequestHook;
			return (url: string, headers = {}) =>
				ignore?.({ url, headers } as IncomingMessage);
		};
		const ignores = start({ undecidedPaths: ["/deployment-resolver/"] });
		expect(ignores("/runtime/project")).toBe(false);
		expect(ignores("/runtime/project", { "x-ploy-request-logs": "off" })).toBe(
			true,
		);
		expect(ignores("/deployment-resolver/resolve?url=app.example.test")).toBe(
			true,
		);
		// Nobody may hide from the traces of a public service.
		expect(start()("/projects", { "x-ploy-request-logs": "off" })).toBe(false);
	});

	it("supports disabling sampling", () => {
		// Set up a low sampling rate to ensure normal requests wouldn't be sampled
		process.env.OTEL_SAMPLE_RATE = "0";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		// Get the sampler from the SDK (we'll need to access it indirectly)
		// Since we can't directly access the sampler, we'll test via the middleware
		expect(sdk).toBeDefined();
	});

	it("supports ratio sampling", () => {
		process.env.OTEL_SAMPLE_RATE = "1";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("supports partial sampling", () => {
		process.env.OTEL_SAMPLE_RATE = "0.5";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("handles an invalid sample rate", () => {
		process.env.OTEL_SAMPLE_RATE = "invalid";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});
});
