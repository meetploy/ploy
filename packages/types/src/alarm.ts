/**
 * Alarm Types
 * These types provide a Ploy-compatible interface for durable alarm scheduling.
 */

/**
 * Options for scheduling an alarm.
 */
export interface AlarmOptions {
	/**
	 * Optional JSON-serializable payload delivered with the alarm.
	 */
	payload?: unknown;

	/**
	 * Optional interval in milliseconds for recurring alarms.
	 * When set, the alarm automatically reschedules after each fire.
	 * The next fire time is calculated as the previous fire time + intervalMs.
	 */
	intervalMs?: number;
}

/**
 * Alarm binding interface for scheduling durable alarms.
 * Alarms are timers that fire an alarm handler at a specified time.
 * They survive restarts and are guaranteed to fire at least once.
 * With intervalMs, alarms become recurring and fire on a fixed interval.
 */
export interface AlarmBinding {
	/**
	 * Schedule an alarm to fire at the given time.
	 * If an alarm with this ID already exists, it is replaced.
	 * @param id - Unique alarm identifier.
	 * @param scheduledTime - Date or Unix timestamp (ms) when the alarm should fire.
	 * @param options - Optional alarm options (payload, intervalMs for recurring).
	 */
	set: (
		id: string,
		scheduledTime: Date | number,
		options?: AlarmOptions | unknown,
	) => Promise<void>;

	/**
	 * Get the details of a scheduled alarm.
	 * @param id - The alarm identifier.
	 * @returns The alarm details, or null if not found.
	 */
	get: (id: string) => Promise<{
		id: string;
		scheduledTime: number;
		payload?: unknown;
		intervalMs?: number;
	} | null>;

	/**
	 * Delete a scheduled alarm.
	 * @param id - The alarm identifier.
	 */
	delete: (id: string) => Promise<void>;
}

/**
 * Event received when a durable alarm fires.
 */
export interface AlarmEvent {
	/**
	 * The alarm identifier.
	 */
	id: string;

	/**
	 * Unix timestamp (ms) when the alarm was scheduled to fire.
	 */
	scheduledTime: number;

	/**
	 * The payload provided when the alarm was set, or undefined.
	 */
	payload?: unknown;

	/**
	 * If set, this alarm is recurring with this interval in milliseconds.
	 */
	intervalMs?: number;
}
