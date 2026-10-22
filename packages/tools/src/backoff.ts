import {
	createThrottledErrorLogger,
	logger as defaultLogger,
	type ThrottleLogTarget,
} from "@meetploy/logger";

export interface BackoffOptions {
	// Delay after a single failure; doubles with every consecutive failure.
	baseMs?: number;
	// Ceiling for the computed delay.
	maxMs?: number;
	// Fraction of the delay added as random jitter, so replicas that started
	// failing at the same moment do not all retry at the same moment.
	jitterRatio?: number;
	random?: () => number;
}

const DEFAULT_BASE_MS = 1_000;
const DEFAULT_MAX_MS = 60_000;
const DEFAULT_JITTER_RATIO = 0.25;

export function backoffDelayMs(
	consecutiveFailures: number,
	options: BackoffOptions = {},
): number {
	const {
		baseMs = DEFAULT_BASE_MS,
		maxMs = DEFAULT_MAX_MS,
		jitterRatio = DEFAULT_JITTER_RATIO,
		random = Math.random,
	} = options;

	const capped = Math.min(
		baseMs * 2 ** Math.max(0, consecutiveFailures),
		maxMs,
	);
	return Math.round(capped + random() * capped * jitterRatio);
}

export interface RetryGateOptions extends BackoffOptions {
	// Minimum time between two `error` level logs within one failure streak.
	escalateIntervalMs?: number;
	// Fields attached to every log line from this gate.
	context?: Record<string, unknown>;
	logger?: ThrottleLogTarget;
}

export interface RetryGate {
	// True while the backoff from the previous failure is still in effect.
	shouldWait: () => boolean;
	// Records a failure, logs it (throttled) and returns the backoff delay.
	fail: (
		message: string,
		error: unknown,
		extra?: Record<string, unknown>,
	) => number;
	// Clears the backoff, logging a recovery only if there was a streak.
	succeed: (message: string) => void;
	readonly consecutiveFailures: number;
}

// Backoff state for work that is driven by an external ticker instead of by a
// self-scheduling loop: the caller keeps its own interval and asks the gate
// whether this tick should do anything. Same throttled logging as
// `startPollingLoop`, so a broken dependency produces one alert rather than one
// per tick.
export function createRetryGate(options: RetryGateOptions = {}): RetryGate {
	const {
		escalateIntervalMs,
		context = {},
		logger = defaultLogger,
		...backoff
	} = options;

	const throttle = createThrottledErrorLogger(logger, { escalateIntervalMs });

	let failures = 0;
	let nextAttemptAt = 0;

	return {
		get consecutiveFailures(): number {
			return failures;
		},

		shouldWait(): boolean {
			return Date.now() < nextAttemptAt;
		},

		fail(
			message: string,
			error: unknown,
			extra: Record<string, unknown> = {},
		): number {
			failures++;
			const nextRetryInMs = backoffDelayMs(failures, backoff);
			nextAttemptAt = Date.now() + nextRetryInMs;

			throttle.fail(message, {
				...context,
				...extra,
				err: error instanceof Error ? error : new Error(String(error)),
				nextRetryInMs,
			});

			return nextRetryInMs;
		},

		succeed(message: string): void {
			failures = 0;
			nextAttemptAt = 0;
			throttle.recover(message, context);
		},
	};
}
