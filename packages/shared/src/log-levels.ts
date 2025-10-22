export const LOG_LEVELS = {
	DEBUG: 0,
	LOG: 0,
	INFO: 10,
	WARN: 20,
	ERROR: 30,
} as const;

export type LogLevel = (typeof LOG_LEVELS)[keyof typeof LOG_LEVELS];

export function getLogLevelName(level: number): string {
	if (level >= LOG_LEVELS.ERROR) {
		return "ERROR";
	}
	if (level >= LOG_LEVELS.WARN) {
		return "WARN";
	}
	if (level >= LOG_LEVELS.INFO) {
		return "INFO";
	}
	return "LOG";
}

export function getLogLevelColor(level: number): string {
	if (level >= LOG_LEVELS.ERROR) {
		return "text-red-400";
	}
	if (level >= LOG_LEVELS.WARN) {
		return "text-yellow-400";
	}
	if (level >= LOG_LEVELS.INFO) {
		return "text-blue-400";
	}
	return "text-gray-300";
}
