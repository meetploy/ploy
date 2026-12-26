/** A project's request logs setting: every request stored, or only counted. */
export type RequestLogsSetting = "full" | "off";

/**
 * On a response, `off` tells the edge not to keep a record of the request. On
 * the request a deployment's worker receives, it tells the tail worker how to
 * treat what that worker logs; it is absent while request logs are "full".
 */
export const REQUEST_LOGS_HEADER = "X-Ploy-Request-Logs";

/** Shown where a project with request logs off has nothing to show. */
export const REQUEST_LOGS_OFF_MESSAGE =
	"Request logs are off for this project, so nothing about single requests or visitors is stored.";

/** `system_setting` row that lets projects turn their request logs off. */
export const REQUEST_LOGS_SETTING_ID = "project_request_logs";

/**
 * How long a change takes at most until every request follows it, with the
 * default cache times: 30 seconds in the deployment resolver and 5 in the
 * handler.
 */
export const REQUEST_LOGS_CHANGE_SECONDS = 35;

/**
 * When the deletion of what is stored may begin after a change. Leaves time
 * for the last lookups with the old setting and for the error alerts of the
 * last minute.
 */
export const REQUEST_LOGS_SETTLE_SECONDS = 120;

const HOUR_MS = 3_600_000;

/** The full hour a time falls into. */
export function fullHour(time: Date | number): Date {
	return new Date(Math.floor(Number(time) / HOUR_MS) * HOUR_MS);
}

/** Whether a stored time tells no more than the hour. */
export function isFullHour(time: Date): boolean {
	return time.getTime() % HOUR_MS === 0;
}

/**
 * Where a read of a project's console lines since a time has to start: with
 * request logs off, the lines only know their hour.
 */
export function consoleLinesSince(
	since: Date,
	requestLogs: RequestLogsSetting,
): Date {
	return requestLogs === "off" ? fullHour(since) : since;
}
