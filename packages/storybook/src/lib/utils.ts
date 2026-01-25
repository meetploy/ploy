import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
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
