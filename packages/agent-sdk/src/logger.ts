/**
 * Lightweight logger for the agent SDK with configurable log levels.
 *
 * Default level is "warn" — only warn and error messages are emitted.
 * Set to "debug" or "info" when troubleshooting agent behaviour.
 */

export type LogLevel = "debug" | "info" | "warn" | "error" | "none";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
	none: 4,
};

export interface Logger {
	debug: (message: string, data?: Record<string, unknown>) => void;
	info: (message: string, data?: Record<string, unknown>) => void;
	warn: (message: string, data?: Record<string, unknown>) => void;
	error: (message: string, data?: Record<string, unknown>) => void;
}

/**
 * Create a logger that respects the given log level threshold.
 * Messages below the threshold are silently dropped.
 */
export function createLogger(level: LogLevel = "warn"): Logger {
	const threshold = LEVEL_PRIORITY[level];

	function emit(
		severity: Exclude<LogLevel, "none">,
		message: string,
		data?: Record<string, unknown>,
	): void {
		if (LEVEL_PRIORITY[severity] < threshold) {
			return;
		}
		const prefix = `["@meetploy/agent-sdk":${severity}]`;
		/* eslint-disable no-console */
		const fn =
			severity === "error"
				? console.error
				: severity === "warn"
					? console.warn
					: severity === "info"
						? console.info
						: console.debug;
		/* eslint-enable no-console */
		if (data) {
			fn(prefix, message, data);
		} else {
			fn(prefix, message);
		}
	}

	return {
		debug: (msg, data) => {
			emit("debug", msg, data);
		},
		info: (msg, data) => {
			emit("info", msg, data);
		},
		warn: (msg, data) => {
			emit("warn", msg, data);
		},
		error: (msg, data) => {
			emit("error", msg, data);
		},
	};
}
