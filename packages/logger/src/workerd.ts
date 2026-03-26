import { isSpanContextValid, trace, TraceFlags } from "@opentelemetry/api";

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

const LOG_LEVELS: Record<LogLevel, number> = {
	trace: 10,
	debug: 20,
	info: 30,
	warn: 40,
	error: 50,
	fatal: 60,
};

class WorkerdLogger {
	private name: string;
	private level: LogLevel;
	private levelValue: number;

	public constructor(options: LoggerOptions = {}) {
		this.name = options.name ?? "ploy";
		this.level = options.level ?? this.getDefaultLevel();
		this.levelValue = LOG_LEVELS[this.level];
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

	private shouldLog(level: LogLevel): boolean {
		return LOG_LEVELS[level] >= this.levelValue;
	}

	private getTraceContext(): object {
		const span = trace.getActiveSpan();
		if (!span) {
			return {};
		}

		const spanContext = span.spanContext();
		if (!isSpanContextValid(spanContext)) {
			return {};
		}

		const projectId = process.env.GOOGLE_CLOUD_PROJECT;
		const traceId = spanContext.traceId;
		const isProduction = process.env.NODE_ENV === "production";

		// Only include Google Cloud Logging fields in production
		if (isProduction) {
			return {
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

		return {};
	}

	private log(level: LogLevel, message: string, extra?: object | Error): void {
		if (!this.shouldLog(level)) {
			return;
		}

		const traceContext = this.getTraceContext();
		const severity =
			PinoLevelToSeverityLookup[level] || PinoLevelToSeverityLookup.info;

		const logData: Record<string, unknown> = {
			severity,
			level: LOG_LEVELS[level],
			name: this.name,
			msg: message,
			...traceContext,
		};

		if (extra instanceof Error) {
			logData.err = {
				type: extra.name,
				message: extra.message,
				stack: extra.stack,
				cause: extra.cause,
			};
		} else if (extra) {
			const serializedExtra: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(extra)) {
				if (value instanceof Error) {
					serializedExtra[key] = {
						type: value.name,
						message: value.message,
						stack: value.stack,
						cause: value.cause,
					};
				} else {
					serializedExtra[key] = value;
				}
			}
			Object.assign(logData, serializedExtra);
		}

		// Use console with structured JSON output
		const consoleMethod =
			level === "fatal" || level === "error" ? "error" : "log";
		// eslint-disable-next-line no-console
		console[consoleMethod](JSON.stringify(logData));
	}

	// Core logging methods
	public trace(message: string, extra?: object): void {
		this.log("trace", message, extra);
	}

	public debug(message: string, extra?: object): void {
		this.log("debug", message, extra);
	}

	public info(message: string, extra?: object): void {
		this.log("info", message, extra);
	}

	public warn(message: string, extra?: object): void {
		this.log("warn", message, extra);
	}

	public error(message: string, error?: Error | object): void {
		this.log("error", message, error);
	}

	public fatal(message: string, error?: Error | object): void {
		this.log("fatal", message, error);
	}

	// Create child logger with additional context
	public child(bindings: object): WorkerdLogger {
		const childLogger = new WorkerdLogger({
			name: this.name,
			level: this.level,
		});
		// Store bindings for later use
		(childLogger as unknown as Record<string, unknown>).bindings = {
			...((this as unknown as Record<string, unknown>).bindings as
				| Record<string, unknown>
				| undefined),
			...bindings,
		};
		return childLogger;
	}
}

// Default logger instance
export const logger = new WorkerdLogger();

// Factory function for creating named loggers
export function createLogger(options: LoggerOptions): WorkerdLogger {
	return new WorkerdLogger(options);
}

export { WorkerdLogger as LLMGatewayLogger };
