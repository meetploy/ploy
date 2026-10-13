export function formatBytes(bytes: number): string {
	if (bytes === 0) {
		return "0 B";
	}
	const k = 1024;
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return `${(bytes / Math.pow(k, i)).toFixed(2)} ${sizes[i]}`;
}

/** Formats a duration in milliseconds, e.g. "<1ms", "42ms", "1.25s", "3.4h". */
export function formatMilliseconds(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) {
		return "N/A";
	}
	if (ms > 0 && ms < 1) {
		return "<1ms";
	}
	if (ms < 1000) {
		return `${ms.toFixed(0)}ms`;
	}
	if (ms < 60_000) {
		return `${(ms / 1000).toFixed(2)}s`;
	}
	if (ms < 3_600_000) {
		return `${(ms / 60_000).toFixed(1)}m`;
	}
	return `${(ms / 3_600_000).toFixed(1)}h`;
}
