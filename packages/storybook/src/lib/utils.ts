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

/** Formats a byte count, e.g. "0 B", "512 B", "1.50 KB", "3.20 MB". */
export function formatBytes(bytes: number): string {
	if (bytes === 0) {
		return "0 B";
	}
	const k = 1024;
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.min(
		Math.floor(Math.log(bytes) / Math.log(k)),
		sizes.length - 1,
	);
	const value = bytes / Math.pow(k, i);
	return `${i === 0 ? String(value) : value.toFixed(2)} ${sizes[i]}`;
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
