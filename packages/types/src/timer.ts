/**
 * Timer Types
 * These types provide a Ploy-compatible interface for durable timer scheduling.
 */

/**
 * Options for scheduling a timer.
 */
export interface TimerOptions {
	/**
	 * Optional JSON-serializable payload delivered with the timer.
	 */
	payload?: unknown;

	/**
	 * Optional interval in milliseconds for recurring timers.
	 * When set, the timer automatically reschedules after each fire.
	 * The next fire time is calculated as the previous fire time + intervalMs.
	 */
	intervalMs?: number;
}

/**
 * Timer binding interface for scheduling durable timers.
 * Timers are timers that fire a timer handler at a specified time.
 * They survive restarts and are guaranteed to fire at least once.
 * With intervalMs, timers become recurring and fire on a fixed interval.
 */
export interface TimerBinding {
	/**
	 * Schedule a timer to fire at the given time.
	 * If a timer with this ID already exists, it is replaced.
	 * @param id - Unique timer identifier.
	 * @param scheduledTime - Date or Unix timestamp (ms) when the timer should fire.
	 * @param options - Optional timer options (payload, intervalMs for recurring).
	 */
	set: (
		id: string,
		scheduledTime: Date | number,
		options?: TimerOptions | unknown,
	) => Promise<void>;

	/**
	 * Get the details of a scheduled timer.
	 * @param id - The timer identifier.
	 * @returns The timer details, or null if not found.
	 */
	get: (id: string) => Promise<{
		id: string;
		scheduledTime: number;
		payload?: unknown;
		intervalMs?: number;
	} | null>;

	/**
	 * Delete a scheduled timer.
	 * @param id - The timer identifier.
	 */
	delete: (id: string) => Promise<void>;
}

/**
 * Event received when a durable timer fires.
 */
export interface TimerEvent {
	/**
	 * The timer identifier.
	 */
	id: string;

	/**
	 * Unix timestamp (ms) when the timer was scheduled to fire.
	 */
	scheduledTime: number;

	/**
	 * The payload provided when the timer was set, or undefined.
	 */
	payload?: unknown;

	/**
	 * If set, this timer is recurring with this interval in milliseconds.
	 */
	intervalMs?: number;
}
