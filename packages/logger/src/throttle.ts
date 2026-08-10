// Consecutive-failure aware error logging.
//
// A background loop that hits a broken dependency (an unreachable database, a
// saturated connection pool) fails on every single tick. Logging each failure
// at `error` turns one incident into hundreds of identical alerts, which is
// both noisy and actively harmful: the signal that something broke is buried
// under the repetition of it still being broken.
//
// This throttle keeps the first failure of a streak at `error` — so alerting
// fires immediately — then demotes the repeats to `warn` and re-escalates a
// single `error` heartbeat every `escalateIntervalMs`, so a sustained outage
// stays visible without flooding. Full detail is retained at `warn` level.

export interface ThrottleLogTarget {
	info: (message: string, extra?: object) => void;
	warn: (message: string, extra?: object) => void;
	error: (message: string, error?: Error | object) => void;
}

export interface ThrottledErrorLoggerOptions {
	// Minimum time between two `error` level logs within one failure streak.
	escalateIntervalMs?: number;
	// A gap longer than this between failures starts a new streak, so the
	// reported counters describe the current incident rather than all time.
	streakResetAfterMs?: number;
}

export interface FailureState {
	consecutiveFailures: number;
	failingForMs: number;
}

const DEFAULT_ESCALATE_INTERVAL_MS = 5 * 60 * 1000;

export class ThrottledErrorLogger {
	private readonly target: ThrottleLogTarget;
	private readonly escalateIntervalMs: number;
	private readonly streakResetAfterMs: number;

	private consecutiveFailures = 0;
	private firstFailureAt = 0;
	private lastFailureAt = 0;
	private lastEscalationAt = 0;

	public constructor(
		target: ThrottleLogTarget,
		options: ThrottledErrorLoggerOptions = {},
	) {
		this.target = target;
		this.escalateIntervalMs =
			options.escalateIntervalMs ?? DEFAULT_ESCALATE_INTERVAL_MS;
		this.streakResetAfterMs =
			options.streakResetAfterMs ?? this.escalateIntervalMs;
	}

	public get failureCount(): number {
		return this.consecutiveFailures;
	}

	// Records a failure and logs it at `error` (first of a streak, or the
	// periodic heartbeat) or `warn` (everything in between).
	public fail(message: string, extra: object = {}): FailureState {
		const now = Date.now();

		if (
			this.consecutiveFailures > 0 &&
			now - this.lastFailureAt > this.streakResetAfterMs
		) {
			this.reset();
		}

		if (this.consecutiveFailures === 0) {
			this.firstFailureAt = now;
		}
		this.consecutiveFailures++;
		this.lastFailureAt = now;

		const state: FailureState = {
			consecutiveFailures: this.consecutiveFailures,
			failingForMs: now - this.firstFailureAt,
		};

		const escalate =
			this.consecutiveFailures === 1 ||
			now - this.lastEscalationAt >= this.escalateIntervalMs;

		if (escalate) {
			this.lastEscalationAt = now;
			this.target.error(message, { ...extra, ...state });
		} else {
			this.target.warn(message, {
				...extra,
				...state,
				nextEscalationInMs: Math.max(
					0,
					this.escalateIntervalMs - (now - this.lastEscalationAt),
				),
			});
		}

		return state;
	}

	// Reports that the operation succeeded again. Only logs when it is actually
	// recovering from a streak, so healthy loops stay silent.
	public recover(message: string, extra: object = {}): void {
		if (this.consecutiveFailures === 0) {
			return;
		}

		const state: FailureState = {
			consecutiveFailures: this.consecutiveFailures,
			failingForMs: Date.now() - this.firstFailureAt,
		};
		this.reset();
		this.target.info(message, { ...extra, ...state });
	}

	public reset(): void {
		this.consecutiveFailures = 0;
		this.firstFailureAt = 0;
		this.lastFailureAt = 0;
		this.lastEscalationAt = 0;
	}
}

export function createThrottledErrorLogger(
	target: ThrottleLogTarget,
	options?: ThrottledErrorLoggerOptions,
): ThrottledErrorLogger {
	return new ThrottledErrorLogger(target, options);
}
