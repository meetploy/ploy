import { requestLogMode } from "@meetploy/logger";

const HOUR_SECONDS = 3600;

/**
 * How long to keep an entry in Redis. The time at which it goes away tells
 * when it was written, so for a request of a project with request logs off
 * it goes away at a full hour, up to an hour later.
 */
export function cacheSeconds(seconds: number, now = Date.now()): number {
	if (requestLogMode() !== "off") {
		return seconds;
	}
	const end = Math.floor(now / 1000) + seconds;
	return seconds + ((HOUR_SECONDS - (end % HOUR_SECONDS)) % HOUR_SECONDS);
}
