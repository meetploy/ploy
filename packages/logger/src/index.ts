import { isSpanContextValid, trace, TraceFlags } from "@opentelemetry/api";
import pino, { type Logger } from "pino";

import {
	anonymousFields,
	getRequestLogContext,
	requestLogMode,
	waitForRequestLogs,
} from "./request-context.js";

export * from "./throttle.js";
export {
	decideRequestLogs,
	getRequestLogContext,
	requestLogMode,
	withRequestLogContext,
	type RequestLogMode,
} from "./request-context.js";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface TraceContext {
	traceId?: string;
	spanId?: string;
	traceFlags?: string;
}

export interface LoggerOptions {
	name?: string;
	level?: LogLevel;
	prettyPrint?: boolean;
}

// Google Cloud Logging severity mapping
const PinoLevelToSeverityLookup: Record<string, string> = {
	trace: "DEBUG",
	debug: "DEBUG",
	info: "INFO",
	warn: "WARNING",
	error: "ERROR",
	fatal: "CRITICAL",
};

class LLMGatewayLogger {
	private logger: Logger;

	public constructor(options: LoggerOptions = {}) {
		const {
			name = "ploy",
			level = this.getDefaultLevel(),
			prettyPrint = this.shouldPrettyPrint(),
		} = options;

		this.logger = pino({
			name,
			level,
			// Always ignore pid and hostname
			base: undefined,
			// Add Google Cloud Logging compatibility
			...(!prettyPrint && {
				formatters: {
					level(label: string, number: number) {
						return {
							severity:
								PinoLevelToSeverityLookup[label] ||
								PinoLevelToSeverityLookup.info,
							level: number,
						};
					},
				},
			}),
			...(prettyPrint && {
				transport: {
					target: "pino-pretty",
					options: {
						colorize: true,
						translateTime: "HH:MM:ss Z",
						ignore: "pid,hostname",
					},
				},
			}),
		});
	}

	private getDefaultLevel(): LogLevel {
		const nodeEnv = process.env.NODE_ENV;
		if (nodeEnv === "test") {
			return "warn";
		}
		if (nodeEnv === "production") {
			return "info";
		}
		return "debug";
	}

	private shouldPrettyPrint(): boolean {
		const nodeEnv = process.env.NODE_ENV;
		const forcePretty = process.env.LOG_PRETTY === "true";
		const forceJson = process.env.LOG_PRETTY === "false";

		if (forceJson) {
			return false;
		}
		if (forcePretty) {
			return true;
		}

		// Pretty print in development, JSON in production
		return nodeEnv !== "production";
	}

	private getTraceContext(): object {
		const span = trace.getActiveSpan();
		if (!span) {
			return getRequestLogContext();
		}

		const spanContext = span.spanContext();
		if (!isSpanContextValid(spanContext)) {
			return getRequestLogContext();
		}

		const projectId = process.env.GOOGLE_CLOUD_PROJECT;
		const traceId = spanContext.traceId;
		const isProduction = process.env.NODE_ENV === "production";

		// Only include Google Cloud Logging fields in production
		if (isProduction) {
			return {
				...getRequestLogContext(),
				// Google Cloud Logging trace correlation
				"logging.googleapis.com/trace": projectId
					? `projects/${projectId}/traces/${traceId}`
					: traceId,
				"logging.googleapis.com/spanId": spanContext.spanId,
				"logging.googleapis.com/trace_sampled": Boolean(
					spanContext.traceFlags & TraceFlags.SAMPLED,
				),
				// Additional context for manual correlation
				traceId,
				spanId: spanContext.spanId,
				traceFlags: spanContext.traceFlags.toString(),
			};
		}

		return getRequestLogContext();
	}

	private serializeErrors(obj: object): object {
		const serialized: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj)) {
			if (value instanceof Error) {
				serialized[key] = {
					type: value.name,
					message: value.message,
					stack: value.stack,
					cause: value.cause,
				};
			} else {
				serialized[key] = value;
			}
		}
		return serialized;
	}

	/**
	 * A line about a request that must not be named keeps its message and what
	 * failed. Below `warn` such a line would only say that there was a request.
	 */
	private write(
		level: LogLevel,
		message: string,
		extra: Error | object | undefined,
	): void {
		const requestLogs = requestLogMode();
		if (requestLogs === "undecided") {
			waitForRequestLogs(() => {
				this.write(level, message, extra);
			});
		} else if (requestLogs === "full") {
			const fields =
				extra instanceof Error
					? { err: extra }
					: this.serializeErrors(extra ?? {});
			this.logger[level]({ ...this.getTraceContext(), ...fields }, message);
		} else if (["warn", "error", "fatal"].includes(level)) {
			this.logger[level](anonymousFields(extra), message);
		}
	}

	// Core logging methods
	public trace(message: string, extra?: object): void {
		this.write("trace", message, extra);
	}

	public debug(message: string, extra?: object): void {
		this.write("debug", message, extra);
	}

	public info(message: string, extra?: object): void {
		this.write("info", message, extra);
	}

	public warn(message: string, extra?: object): void {
		this.write("warn", message, extra);
	}

	public error(message: string, error?: Error | object): void {
		this.write("error", message, error);
	}

	public fatal(message: string, error?: Error | object): void {
		this.write("fatal", message, error);
	}

	// Create child logger with additional context
	public child(bindings: object): LLMGatewayLogger {
		const childPino = this.logger.child(bindings);
		const childLogger = Object.create(
			LLMGatewayLogger.prototype,
		) as LLMGatewayLogger;
		(childLogger as unknown as { logger: Logger }).logger = childPino;
		return childLogger;
	}
}

// Default logger instance
export const logger = new LLMGatewayLogger();

// Factory function for creating named loggers
export function createLogger(options: LoggerOptions): LLMGatewayLogger {
	return new LLMGatewayLogger(options);
}

export { LLMGatewayLogger };
export type { Logger };
