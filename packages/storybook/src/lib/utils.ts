import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
	return twMerge(clsx(inputs));
}

/**
 * Formats a timestamp to show time in the user's browser timezone
 */
export function formatLogTime(timestamp?: string | Date | null): string {
	if (!timestamp) {
		return "";
	}
	return new Date(timestamp).toLocaleTimeString();
}

/**
 * Formats a duration in milliseconds to a human-readable string
 * @param ms - Duration in milliseconds (can be null)
 * @returns Formatted string (e.g., "150ms", "2.5s", "1.5m", or "-" for null)
 */
export function formatDuration(ms: number | null): string {
	if (ms === null) {
		return "-";
	}
	if (ms < 1000) {
		return `${String(ms)}ms`;
	}
	if (ms < 60000) {
		return `${(ms / 1000).toFixed(1)}s`;
	}
	return `${(ms / 60000).toFixed(1)}m`;
}
