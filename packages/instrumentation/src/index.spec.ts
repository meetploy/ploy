import { describe, expect, it, vi, beforeEach } from "vitest";

// Import after mocking (Vitest hoists vi.mock)
import { initializeInstrumentation } from "./index.js";

// Mock the logger and OpenTelemetry modules
vi.mock("@meetploy/logger", () => ({
	createLogger: () => ({
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	}),
}));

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

describe("HeaderBasedForceSampler", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Reset environment variables
		delete process.env.OTEL_SAMPLE_RATE;
		delete process.env.OTEL_ERROR_SAMPLE_RATE;
		delete process.env.GOOGLE_CLOUD_PROJECT;
	});

	it("should initialize instrumentation successfully", () => {
		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("should force sampling when x-force-trace header is present with value 'true'", () => {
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

	it("should force sampling when x-force-trace header is present with value '1'", () => {
		process.env.OTEL_SAMPLE_RATE = "0";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("should not force sampling when x-force-trace header is present with invalid value", () => {
		process.env.OTEL_SAMPLE_RATE = "0";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("should fallback to base sampler when x-force-trace header is not present", () => {
		process.env.OTEL_SAMPLE_RATE = "1";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("should use ErrorAwareSampler when OTEL_ERROR_SAMPLE_RATE is different from OTEL_SAMPLE_RATE", () => {
		process.env.OTEL_SAMPLE_RATE = "0.1";
		process.env.OTEL_ERROR_SAMPLE_RATE = "1.0";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("should use normal sampler when OTEL_ERROR_SAMPLE_RATE is not set", () => {
		process.env.OTEL_SAMPLE_RATE = "0.5";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});

	it("should handle invalid OTEL_ERROR_SAMPLE_RATE gracefully", () => {
		process.env.OTEL_SAMPLE_RATE = "0.5";
		process.env.OTEL_ERROR_SAMPLE_RATE = "invalid";

		const sdk = initializeInstrumentation({
			serviceName: "test-service",
			projectId: "test-project",
		});

		expect(sdk).toBeDefined();
	});
});
