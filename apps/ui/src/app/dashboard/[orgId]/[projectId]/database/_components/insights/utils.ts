/**
 * Formats a duration in milliseconds to a human-readable string with fixed precision.
 * For use in database insights where values are always defined.
 * @param ms - Duration in milliseconds
 * @returns Formatted string (e.g., "150.0ms", "2.50s", "1.50m")
 */
export function formatDuration(ms: number): string {
	if (ms < 1000) {
		return `${ms.toFixed(1)}ms`;
	}
	if (ms < 60000) {
		return `${(ms / 1000).toFixed(2)}s`;
	}
	return `${(ms / 60000).toFixed(2)}m`;
}

/**
 * Formats a number with K/M suffixes for large values.
 * @param num - Number to format
 * @returns Formatted string (e.g., "1.50M", "2.50K", "500")
 */
export function formatNumber(num: number): string {
	if (num >= 1000000) {
		return `${(num / 1000000).toFixed(2)}M`;
	}
	if (num >= 1000) {
		return `${(num / 1000).toFixed(2)}K`;
	}
	return num.toLocaleString();
}

/**
 * Formats an ISO timestamp to a localized date-time string.
 * @param isoString - ISO timestamp string
 * @returns Localized date-time string
 */
export function formatDateTime(isoString: string): string {
	const date = new Date(isoString);
	return date.toLocaleString();
}

/**
 * Query type variants for Tag component styling.
 */
export const queryTypeVariants: Record<
	string,
	| "default"
	| "success"
	| "error"
	| "warning"
	| "purple"
	| "blue"
	| "orange"
	| "emerald"
> = {
	SELECT: "blue",
	INSERT: "success",
	UPDATE: "warning",
	DELETE: "error",
	CREATE: "purple",
	DROP: "error",
	ALTER: "orange",
	PRAGMA: "default",
	OTHER: "default",
};
