import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";

import { withQueryTags } from "@meetploy/db";
import { withRequestLogContext } from "@meetploy/logger";

import { recordPlatformOperation } from "./platform-metrics.js";

export interface BackgroundTaskOptions {
	serviceName: string;
	action: string;
}

/**
 * Runs work that a background task found for a project. If the request logs
 * of that project are off, no line or span says what was done for whom.
 */
export async function runProjectWork<T>(
	requestLogsOff: boolean,
	fn: () => Promise<T>,
): Promise<T> {
	return requestLogsOff
		? await withRequestLogContext({ requestLogs: "off" }, () =>
				context.with(suppressTracing(context.active()), fn),
			)
		: await fn();
}

export async function runBackgroundTask<T>(
	options: BackgroundTaskOptions,
	fn: () => Promise<T>,
): Promise<T> {
	const tracer = trace.getTracer(options.serviceName);

	return await tracer.startActiveSpan(
		options.action,
		{
			kind: SpanKind.INTERNAL,
			attributes: { "job.action": options.action },
		},
		async (span) => {
			try {
				const result = await withQueryTags({ action: options.action }, fn);
				span.setStatus({ code: SpanStatusCode.OK });
				recordPlatformOperation("background_task", "success");
				return result;
			} catch (error) {
				recordPlatformOperation("background_task", "failure");
				const exception =
					error instanceof Error ? error : new Error(String(error));
				span.recordException(exception);
				span.setStatus({
					code: SpanStatusCode.ERROR,
					message: exception.message,
				});
				throw error;
			} finally {
				span.end();
			}
		},
	);
}
