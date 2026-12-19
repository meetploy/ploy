import { unstable_cache } from "next/cache";

/**
 * The time-based window in seconds: 60 unless ISR_REVALIDATE_SECONDS sets a
 * shorter one (the e2e uses a few seconds).
 */
export function isrWindowSeconds(): number {
	const seconds = Number(process.env.ISR_REVALIDATE_SECONDS);
	return Number.isInteger(seconds) && seconds > 0 && seconds < 60
		? seconds
		: 60;
}

/**
 * A segment's `revalidate` must be a literal, so a shorter window from the
 * environment is applied through a cached read, which lowers the page's
 * revalidate to its own.
 */
export async function applyIsrWindow(): Promise<number> {
	const seconds = isrWindowSeconds();
	await unstable_cache(async () => seconds, ["isr-window", String(seconds)], {
		revalidate: seconds,
	})();
	return seconds;
}

/** Whether a request carries the revalidation secret from REVALIDATE_SECRET. */
export function hasRevalidateSecret(value: string | null | undefined): boolean {
	const secret = process.env.REVALIDATE_SECRET;
	return Boolean(secret) && value === secret;
}
