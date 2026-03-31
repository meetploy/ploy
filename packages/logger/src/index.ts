import { Logging } from "@google-cloud/logging";
import { isSpanContextValid, trace, TraceFlags } from "@opentelemetry/api";
import pino, { type Logger } from "pino";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface TraceContext {
	traceId?: string;
	spanId?: string;
	traceFlags?: string;
}

export interface GoogleCloudLoggingOptions {
	enabled?: boolean;
	projectId?: string;
	logName?: string;
	resourceType?: string;
	labels?: Record<string, string>;
}

export interface LoggerOptions {
	name?: string;
	level?: LogLevel;
	prettyPrint?: boolean;
	cloudLogging?: boolean | GoogleCloudLoggingOptions;
}

interface ResolvedGoogleCloudLoggingOptions {
	projectId?: string;
	logName: string;
	resourceType: string;
	labels?: Record<string, string>;
}

interface LoggerInternals {
	bindings?: Record<string, unknown>;
	cloudLogging?: GoogleCloudLoggerTransport;
	logger?: Logger;
	name?: string;
}

type GoogleCloudLog = ReturnType<Logging["log"]>;

// Google Cloud Logging severity mapping
const PinoLevelToSeverityLookup: Record<LogLevel, string> = {
	trace: "DEBUG",
	debug: "DEBUG",
	info: "INFO",
	warn: "WARNING",
	error: "ERROR",
	fatal: "CRITICAL",
};

const GoogleCloudRuntimeEnvironmentVariables = [
	"K_SERVICE",
	"K_REVISION",
	"K_CONFIGURATION",
	"GAE_SERVICE",
	"GAE_VERSION",
	"FUNCTION_TARGET",
	"FUNCTION_SIGNATURE_TYPE",
	"FUNCTION_NAME",
	"X_GOOGLE_FUNCTION_NAME",
	"CLOUD_RUN_JOB",
	"CLOUD_RUN_EXECUTION",
] as const;

function parseBooleanEnvValue(value?: string): boolean | undefined {
	if (!value) {
		return undefined;
	}

	const normalized = value.trim().toLowerCase();

	if (["1", "true", "yes", "on"].includes(normalized)) {
		return true;
	}

	if (["0", "false", "no", "off"].includes(normalized)) {
		return false;
	}

	return undefined;
}

function parseGoogleCloudLabels(
	value?: string,
): Record<string, string> | undefined {
	if (!value) {
		return undefined;
	}

	try {
		const parsed: unknown = JSON.parse(value);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return undefined;
		}
		const record = parsed as Record<string, unknown>;

		return Object.fromEntries(
			Object.entries(record).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		);
	} catch {
		return undefined;
	}
}

function isGoogleCloudRuntime(): boolean {
	return GoogleCloudRuntimeEnvironmentVariables.some((variableName) =>
		Boolean(process.env[variableName]),
	);
}

function resolveGoogleCloudLoggingOptions(
	name: string,
	cloudLogging?: boolean | GoogleCloudLoggingOptions,
): ResolvedGoogleCloudLoggingOptions | undefined {
	const inlineOptions =
		typeof cloudLogging === "boolean"
			? { enabled: cloudLogging }
			: cloudLogging;
	const enabled =
		inlineOptions?.enabled ??
		parseBooleanEnvValue(process.env.GOOGLE_CLOUD_LOGGING_ENABLED) ??
		false;

	if (!enabled) {
		return undefined;
	}

	if (!isGoogleCloudRuntime()) {
		return undefined;
	}

	const envLabels = parseGoogleCloudLabels(
		process.env.GOOGLE_CLOUD_LOGGING_LABELS,
	);
	const labels = {
		...envLabels,
		...inlineOptions?.labels,
	};

	return {
		projectId:
			inlineOptions?.projectId ??
			process.env.GOOGLE_CLOUD_LOGGING_PROJECT_ID ??
			process.env.GOOGLE_CLOUD_PROJECT,
		logName:
			inlineOptions?.logName ??
			process.env.GOOGLE_CLOUD_LOGGING_LOG_NAME ??
			name,
		resourceType:
			inlineOptions?.resourceType ??
			process.env.GOOGLE_CLOUD_LOGGING_RESOURCE_TYPE ??
			"global",
		labels: Object.keys(labels).length > 0 ? labels : undefined,
	};
}

class GoogleCloudLoggerTransport {
	private readonly log: GoogleCloudLog;
	private writeFailureLogged = false;

	public constructor(
		private readonly name: string,
		private readonly options: ResolvedGoogleCloudLoggingOptions,
	) {
		const logging = new Logging(
			options.projectId ? { projectId: options.projectId } : {},
		);

		this.log = logging.log(options.logName);
	}

	public write(level: LogLevel, message: string, payload: object): void {
		const entryMetadata = {
			resource: {
				type: this.options.resourceType,
			},
			severity: PinoLevelToSeverityLookup[level],
			...(this.options.labels ? { labels: this.options.labels } : {}),
			...this.getTraceMetadata(),
		};
		const entry = this.log.entry(entryMetadata, {
			logger: this.name,
			msg: message,
			...payload,
		});

		void this.log.write(entry).catch((error: unknown) => {
			if (this.writeFailureLogged) {
				return;
			}

			this.writeFailureLogged = true;

			const messageSuffix =
				error instanceof Error
					? `${error.name}: ${error.message}`
					: String(error);
			process.stderr.write(
				`[logger] Failed to write to Google Cloud Logging: ${messageSuffix}\n`,
			);
		});
	}

	private getTraceMetadata(): Record<string, unknown> {
		const span = trace.getActiveSpan();
		if (!span) {
			return {};
		}

		const spanContext = span.spanContext();
		if (!isSpanContextValid(spanContext)) {
			return {};
		}

		const projectId =
			this.options.projectId ?? process.env.GOOGLE_CLOUD_PROJECT;
		const tracePath = projectId
			? `projects/${projectId}/traces/${spanContext.traceId}`
			: spanContext.traceId;

		return {
			trace: tracePath,
			spanId: spanContext.spanId,
			traceSampled: Boolean(spanContext.traceFlags & TraceFlags.SAMPLED),
		};
	}
}

class LLMGatewayLogger {
	private readonly logger: Logger;
	private readonly bindings: Record<string, unknown>;
	private readonly name: string;
	private readonly cloudLogging?: GoogleCloudLoggerTransport;

	public constructor(
		options: LoggerOptions = {},
		internals: LoggerInternals = {},
	) {
		const {
			name = internals.name ?? "ploy",
			level = this.getDefaultLevel(),
			prettyPrint = this.shouldPrettyPrint(),
		} = options;

		const resolvedCloudLoggingOptions = internals.cloudLogging
			? undefined
			: resolveGoogleCloudLoggingOptions(name, options.cloudLogging);

		this.name = name;
		this.bindings = internals.bindings ?? {};
		this.cloudLogging =
			internals.cloudLogging ??
			(resolvedCloudLoggingOptions
				? new GoogleCloudLoggerTransport(name, resolvedCloudLoggingOptions)
				: undefined);
		this.logger =
			internals.logger ??
			pino({
				name,
				level,
				// Always ignore pid and hostname
				base: undefined,
				// Add Google Cloud Logging compatibility
				...(!prettyPrint && {
					formatters: {
						level(label: string, number: number) {
							const mappedLevel = label as LogLevel;
							return {
								severity: PinoLevelToSeverityLookup[mappedLevel],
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
				// Google Cloud Logging trace correlation for stdout collectors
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

	private serializeError(error: Error): object {
		return {
			type: error.name,
			message: error.message,
			stack: error.stack,
			cause: error.cause,
		};
	}

	private serializeErrors(obj: object): object {
		const serialized: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj)) {
			if (value instanceof Error) {
				serialized[key] = this.serializeError(value);
			} else {
				serialized[key] = value;
			}
		}
		return serialized;
	}

	private emit(level: LogLevel, message: string, extra?: object | Error): void {
		const traceContext = this.getTraceContext();
		const pinoPayload: Record<string, unknown> = { ...traceContext };
		const cloudPayload: Record<string, unknown> = {
			...this.bindings,
			...traceContext,
		};

		if (extra instanceof Error) {
			pinoPayload.err = extra;
			cloudPayload.err = this.serializeError(extra);
		} else if (extra) {
			const serialized = this.serializeErrors(extra);
			Object.assign(pinoPayload, serialized);
			Object.assign(cloudPayload, serialized);
		}

		switch (level) {
			case "trace":
				this.logger.trace(pinoPayload, message);
				break;
			case "debug":
				this.logger.debug(pinoPayload, message);
				break;
			case "info":
				this.logger.info(pinoPayload, message);
				break;
			case "warn":
				this.logger.warn(pinoPayload, message);
				break;
			case "error":
				this.logger.error(pinoPayload, message);
				break;
			case "fatal":
				this.logger.fatal(pinoPayload, message);
				break;
		}

		this.cloudLogging?.write(level, message, cloudPayload);
	}

	// Core logging methods
	public trace(message: string, extra?: object): void {
		this.emit("trace", message, extra);
	}

	public debug(message: string, extra?: object): void {
		this.emit("debug", message, extra);
	}

	public info(message: string, extra?: object): void {
		this.emit("info", message, extra);
	}

	public warn(message: string, extra?: object): void {
		this.emit("warn", message, extra);
	}

	public error(message: string, error?: Error | object): void {
		this.emit("error", message, error);
	}

	public fatal(message: string, error?: Error | object): void {
		this.emit("fatal", message, error);
	}

	// Create child logger with additional context
	public child(bindings: object): LLMGatewayLogger {
		const childPino = this.logger.child(bindings);

		return new LLMGatewayLogger(
			{ name: this.name },
			{
				bindings: {
					...this.bindings,
					...bindings,
				},
				cloudLogging: this.cloudLogging,
				logger: childPino,
				name: this.name,
			},
		);
	}
}

let defaultLogger: LLMGatewayLogger | undefined;

function getDefaultLogger(): LLMGatewayLogger {
	defaultLogger ??= new LLMGatewayLogger();
	return defaultLogger;
}

// Default logger instance
export const logger = new Proxy({} as LLMGatewayLogger, {
	get(_target, property, receiver) {
		const instance = getDefaultLogger();
		const value: unknown = Reflect.get(instance, property, receiver);

		if (typeof value === "function") {
			return (...args: unknown[]) => {
				const result: unknown = Reflect.apply(value, instance, args);
				return result;
			};
		}

		return value;
	},
});

// Factory function for creating named loggers
export function createLogger(options: LoggerOptions): LLMGatewayLogger {
	return new LLMGatewayLogger(options);
}

export { LLMGatewayLogger };
export type { Logger };
