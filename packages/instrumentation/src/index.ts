import { TraceExporter } from "@google-cloud/opentelemetry-cloud-trace-exporter";
import { CloudPropagator } from "@google-cloud/opentelemetry-cloud-trace-propagator";
import { trace } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { CompositePropagator } from "@opentelemetry/core";
import {
	W3CTraceContextPropagator,
	W3CBaggagePropagator,
} from "@opentelemetry/core";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

import { createLogger } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import {
	initialRequestLogs,
	type DiagnosticMiddlewareOptions,
} from "./diagnostics.js";
import {
	startPlatformMetrics,
	stopPlatformMetrics,
} from "./platform-metrics.js";
import { getSamplerConfig } from "./samplers/config.js";

const logger = createLogger({ name: "instrumentation" });

export interface InstrumentationConfig {
	serviceName: string;
	projectId?: string;
	/**
	 * Leaves requests out that carry `X-Ploy-Request-Logs`. Only for a service
	 * that nobody else can call: a caller could hide from its traces with it.
	 */
	requestLogs?: DiagnosticMiddlewareOptions;
}

export function initializeInstrumentation(
	config: InstrumentationConfig,
): NodeSDK {
	const projectId = config.projectId ?? process.env.GOOGLE_CLOUD_PROJECT;

	// Use Google Cloud Trace exporter for direct integration
	const traceExporter = new TraceExporter({
		projectId,
	});

	// Use BatchSpanProcessor as recommended by Google Cloud documentation
	const spanProcessor = new BatchSpanProcessor(traceExporter);

	const { sampler, description: samplingDescription } = getSamplerConfig();

	// Configure composite propagator to support both W3C and Google Cloud formats
	const propagator = new CompositePropagator({
		propagators: [
			new CloudPropagator(),
			new W3CTraceContextPropagator(),
			new W3CBaggagePropagator(),
		],
	});

	const sdk = new NodeSDK({
		spanProcessors: [spanProcessor],
		sampler,
		serviceName: config.serviceName,
		textMapPropagator: propagator,
		instrumentations: [
			getNodeAutoInstrumentations({
				"@opentelemetry/instrumentation-fs": {
					enabled: false,
				},
				"@opentelemetry/instrumentation-http": {
					ignoreIncomingRequestHook: (request) =>
						config.requestLogs !== undefined &&
						initialRequestLogs(
							request.url ?? "/",
							request.headers[REQUEST_LOGS_HEADER.toLowerCase()],
							config.requestLogs.undecidedPaths,
						) !== "full",
				},
			}),
		],
	});

	try {
		sdk.start();
		void startPlatformMetrics();

		logger.info(
			`OpenTelemetry started successfully for project: ${projectId ?? "(not set)"}, service: ${config.serviceName}`,
		);
		logger.info(`Tracing configuration`, {
			projectId,
			serviceName: config.serviceName,
			samplingDescription,
		});

		// Validate authentication
		if (!projectId && process.env.NODE_ENV === "production") {
			logger.warn("⚠️  GOOGLE_CLOUD_PROJECT not set - traces may not export");
		}
	} catch (error) {
		logger.error("❌ Error initializing OpenTelemetry SDK:", error as Error);
		logger.error("Troubleshooting steps:");
		logger.error("1. Set GOOGLE_CLOUD_PROJECT environment variable");
		logger.error("2. Ensure Cloud Trace API is enabled");
		logger.error("3. Verify service account has Trace Agent role");
		logger.error("4. Check GOOGLE_APPLICATION_CREDENTIALS is set");
		throw error;
	}

	return sdk;
}

export async function shutdownInstrumentation(sdk: NodeSDK): Promise<void> {
	try {
		logger.info("Shutting down OpenTelemetry SDK");
		await sdk.shutdown();
		logger.info("OpenTelemetry SDK shut down successfully");
	} catch (error) {
		// Don't rethrow - failing to export traces shouldn't block graceful shutdown.
		// This commonly happens in local/test environments without Google Cloud credentials.
		logger.warn("Error shutting down OpenTelemetry SDK (non-critical)", {
			err: error,
		});
	} finally {
		await stopPlatformMetrics();
	}
}

// Re-export trace API for convenience
export { trace };

// Re-export middleware
export {
	createTracingMiddleware,
	type TracingMiddlewareOptions,
} from "./middleware.js";

export {
	createRequestObservabilityMiddleware,
	type RequestObservabilityOptions,
} from "./request-observability.js";

// Re-export hono logger
export {
	NEXTJS_CACHE_OPERATIONS,
	NEXTJS_CACHE_OUTCOMES,
	recordNextjsCacheOperation,
	setNextjsCacheRedisMemory,
	setNextjsCacheUsage,
	type NextjsCacheOperation,
	type NextjsCacheOutcome,
	observeDbStatements,
	recordDbResponseMemoryError,
	recordDbStatement,
	type DbStatementCounts,
	PLATFORM_OPERATION_KINDS,
	recordPlatformOperation,
	recordPlatformHttpRequest,
	renderPlatformMetrics,
	startPlatformMetrics,
	stopPlatformMetrics,
	type PlatformOperationKind,
	type PlatformOperationOutcome,
} from "./platform-metrics.js";
export { createPlatformMetricsMiddleware } from "./platform-http-metrics.js";
export { createHonoRequestLogger } from "./logger.js";

export {
	runBackgroundTask,
	runProjectWork,
	type BackgroundTaskOptions,
} from "./background-task.js";

export * from "./diagnostics.js";
