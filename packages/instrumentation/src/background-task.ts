import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";

import { withQueryTags } from "@meetploy/db";

export interface BackgroundTaskOptions {
	serviceName: string;
	action: string;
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
				return result;
			} catch (error) {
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
