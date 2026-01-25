/**
 * Re-export common utilities from storybook for convenience.
 * Prefer importing directly from @meetploy/storybook in new code.
 */
export { cn, formatLogTime, formatDuration } from "@meetploy/storybook";

/**
 * Formats a context size number into a human-readable string with k/M suffixes
 * @param contextSize - The context size in tokens
 * @returns Formatted string (e.g., "128k", "1M", "—")
 */
export function formatContextSize(contextSize?: number): string {
	if (!contextSize) {
		return "—";
	}
	if (contextSize >= 1000000) {
		return `${(contextSize / 1000000).toFixed(contextSize % 1000000 === 0 ? 0 : 1)}M`;
	}
	if (contextSize >= 1000) {
		return `${(contextSize / 1000).toFixed(contextSize % 1000 === 0 ? 0 : 1)}k`;
	}
	return contextSize.toString();
}

/**
 * Formats a timestamp to show date and time in the user's browser timezone
 * @param timestamp - ISO timestamp string or Date object
 * @returns Formatted date and time string (e.g., "1/28/2025, 2:30:45 PM")
 */
export function formatLogDateTime(timestamp?: string | Date | null): string {
	if (!timestamp) {
		return "";
	}
	return new Date(timestamp).toLocaleString();
}
