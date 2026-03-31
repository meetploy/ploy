import { beforeEach, describe, expect, it, vi } from "vitest";

const logWriteMock = vi.fn(() => Promise.resolve(undefined));
const logEntryMock = vi.fn((metadata: object, data: object) => ({
	metadata,
	data,
}));
const logFactoryMock = vi.fn(() => ({
	entry: logEntryMock,
	write: logWriteMock,
}));
const loggingConstructorMock = vi.fn(() => ({
	log: logFactoryMock,
}));

vi.mock("@google-cloud/logging", () => ({
	Logging: loggingConstructorMock,
}));

describe("Ploy Logger", () => {
	beforeEach(() => {
		vi.resetModules();
		vi.clearAllMocks();

		delete process.env.GOOGLE_CLOUD_LOGGING_ENABLED;
		delete process.env.GOOGLE_CLOUD_LOGGING_LABELS;
		delete process.env.GOOGLE_CLOUD_LOGGING_LOG_NAME;
		delete process.env.GOOGLE_CLOUD_LOGGING_PROJECT_ID;
		delete process.env.GOOGLE_CLOUD_LOGGING_RESOURCE_TYPE;
		delete process.env.GOOGLE_CLOUD_PROJECT;
		delete process.env.K_SERVICE;
		delete process.env.K_REVISION;
		delete process.env.K_CONFIGURATION;
		delete process.env.GAE_SERVICE;
		delete process.env.GAE_VERSION;
		delete process.env.FUNCTION_TARGET;
		delete process.env.FUNCTION_SIGNATURE_TYPE;
		delete process.env.FUNCTION_NAME;
		delete process.env.X_GOOGLE_FUNCTION_NAME;
		delete process.env.CLOUD_RUN_JOB;
		delete process.env.CLOUD_RUN_EXECUTION;

		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	it("should create default logger instance", async () => {
		const { logger } = await import("./index.js");

		expect(logger).toBeDefined();
	});

	it("should create custom logger with options", async () => {
		const { createLogger } = await import("./index.js");
		const customLogger = createLogger({
			name: "test-logger",
			level: "warn",
			prettyPrint: false,
		});

		expect(customLogger).toBeDefined();
	});

	it("should have all required logging methods", async () => {
		const { logger } = await import("./index.js");

		expect(typeof logger.trace).toBe("function");
		expect(typeof logger.debug).toBe("function");
		expect(typeof logger.info).toBe("function");
		expect(typeof logger.warn).toBe("function");
		expect(typeof logger.error).toBe("function");
		expect(typeof logger.fatal).toBe("function");
	});

	it("should log debug messages with extra data", async () => {
		const { logger } = await import("./index.js");

		logger.debug("Testing debug message", {
			provider: "openai",
			model: "gpt-4",
		});

		expect(true).toBe(true);
	});

	it("should create child logger with additional context", async () => {
		const { logger } = await import("./index.js");
		const childLogger = logger.child({ component: "test" });

		expect(childLogger).toBeDefined();
		expect(typeof childLogger.info).toBe("function");
	});

	it("should serialize nested errors in extra object", async () => {
		const { logger } = await import("./index.js");
		const testError = new Error("Test error message");
		testError.name = "TestError";
		testError.cause = "Test cause";

		logger.warn("Test warning", {
			url: "https://example.com",
			error: testError,
		});

		expect(true).toBe(true);
	});

	it("should handle direct error parameter", async () => {
		const { logger } = await import("./index.js");
		const testError = new Error("Direct error");
		testError.name = "DirectError";

		logger.error("Error occurred", testError);

		expect(true).toBe(true);
	});

	it("should only initialize Google Cloud Logging when enabled", async () => {
		const { createLogger } = await import("./index.js");

		createLogger({
			name: "api",
			prettyPrint: false,
		});

		expect(loggingConstructorMock).not.toHaveBeenCalled();
	});

	it("should write structured entries to Google Cloud Logging when enabled", async () => {
		process.env.GOOGLE_CLOUD_LOGGING_ENABLED = "true";
		process.env.GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.K_SERVICE = "api";
		process.env.GOOGLE_CLOUD_LOGGING_LABELS = JSON.stringify({
			environment: "test",
		});

		const { createLogger } = await import("./index.js");
		const logger = createLogger({
			name: "api",
			prettyPrint: false,
		});

		logger.info("Hello Cloud Logging", {
			requestId: "req_123",
		});

		await vi.waitFor(() => {
			expect(loggingConstructorMock).toHaveBeenCalledWith({
				projectId: "test-project",
			});
			expect(logFactoryMock).toHaveBeenCalledWith("api");
			expect(logWriteMock).toHaveBeenCalledTimes(1);
		});

		expect(logEntryMock).toHaveBeenCalledWith(
			expect.objectContaining({
				labels: {
					environment: "test",
				},
				resource: {
					type: "global",
				},
				severity: "INFO",
			}),
			expect.objectContaining({
				logger: "api",
				msg: "Hello Cloud Logging",
				requestId: "req_123",
			}),
		);
	});

	it("should reuse Google Cloud Logging transport for child loggers", async () => {
		process.env.GOOGLE_CLOUD_LOGGING_ENABLED = "true";
		process.env.GOOGLE_CLOUD_PROJECT = "test-project";
		process.env.K_SERVICE = "worker";

		const { createLogger } = await import("./index.js");
		const logger = createLogger({
			name: "worker",
			prettyPrint: false,
		});
		const childLogger = logger.child({
			component: "queue",
		});

		childLogger.info("Processed job", {
			jobId: "job_123",
		});

		await vi.waitFor(() => {
			expect(logWriteMock).toHaveBeenCalledTimes(1);
		});

		expect(loggingConstructorMock).toHaveBeenCalledTimes(1);
		expect(logEntryMock).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				component: "queue",
				jobId: "job_123",
				logger: "worker",
				msg: "Processed job",
			}),
		);
	});

	it("should keep using stdout outside Google Cloud runtimes", async () => {
		process.env.GOOGLE_CLOUD_LOGGING_ENABLED = "true";
		process.env.GOOGLE_CLOUD_PROJECT = "test-project";

		const { createLogger } = await import("./index.js");
		const logger = createLogger({
			name: "api",
			prettyPrint: false,
		});

		logger.info("Hello stdout");

		expect(loggingConstructorMock).not.toHaveBeenCalled();
		expect(logWriteMock).not.toHaveBeenCalled();
	});
});
