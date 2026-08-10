import {
	createThrottledErrorLogger,
	logger as defaultLogger,
	type ThrottleLogTarget,
} from "@meetploy/logger";

import { backoffDelayMs } from "./backoff.js";

// A background polling loop that degrades gracefully when its dependencies do.
//
// `setInterval` is the wrong primitive for async polling: it fires on a fixed
// cadence regardless of whether the previous run finished, so a slow database
// makes cycles overlap and pile up on the connection pool — adding load exactly
// when the dependency is already struggling — and it retries at full speed
// forever, emitting one error log per tick per replica.
//
// This loop instead reschedules itself only after the previous run settles
// (cycles can never overlap), backs off exponentially with jitter while it is
// failing, and throttles its own error logging so one incident produces one
// alert plus a periodic heartbeat rather than a log line every second.

export interface PollingLoopOptions {
	// Identifies the loop in log output, e.g. "workflow-executions".
	name: string;
	// Delay between the end of a successful run and the start of the next.
	intervalMs: number;
	// The work to run. Must throw on failure — the loop owns error handling.
	poll: () => Promise<void>;
	// Upper bound for the backoff delay while failing.
	maxBackoffMs?: number;
	// Fraction of the delay added as random jitter, to desynchronize replicas.
	jitterRatio?: number;
	// Minimum time between two `error` level logs during one failure streak.
	escalateIntervalMs?: number;
	// Run the first cycle immediately instead of after `intervalMs`.
	runImmediately?: boolean;
	// Extra fields attached to every log line from this loop.
	context?: Record<string, unknown>;
	// Injectable for tests.
	logger?: ThrottleLogTarget;
	random?: () => number;
}

export interface PollingLoop {
	// Stops scheduling and resolves once the in-flight cycle has settled.
	stop: () => Promise<void>;
}

const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_JITTER_RATIO = 0.25;

export function startPollingLoop(options: PollingLoopOptions): PollingLoop {
	const {
		name,
		intervalMs,
		poll,
		maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
		jitterRatio = DEFAULT_JITTER_RATIO,
		escalateIntervalMs,
		runImmediately = false,
		context = {},
		logger = defaultLogger,
		random = Math.random,
	} = options;

	const throttle = createThrottledErrorLogger(logger, { escalateIntervalMs });

	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let running: Promise<unknown> | null = null;
	let consecutiveFailures = 0;

	async function runOnce(): Promise<number> {
		try {
			await poll();
		} catch (error) {
			consecutiveFailures++;
			const nextRetryInMs = backoffDelayMs(consecutiveFailures, {
				baseMs: intervalMs,
				maxMs: maxBackoffMs,
				jitterRatio,
				random,
			});
			throttle.fail(`Polling cycle failed: ${name}`, {
				...context,
				poller: name,
				err: error instanceof Error ? error : new Error(String(error)),
				nextRetryInMs,
			});
			return nextRetryInMs;
		}

		consecutiveFailures = 0;
		throttle.recover(`Polling recovered: ${name}`, {
			...context,
			poller: name,
		});
		return intervalMs;
	}

	function schedule(delayMs: number): void {
		if (stopped) {
			return;
		}
		timer = setTimeout(() => {
			void tick();
		}, delayMs);
	}

	async function tick(): Promise<void> {
		timer = null;
		if (stopped) {
			return;
		}

		const cycle = runOnce();
		running = cycle;

		let delayMs: number;
		try {
			delayMs = await cycle;
		} finally {
			running = null;
		}

		schedule(delayMs);
	}

	logger.info(`Polling started: ${name}`, {
		...context,
		poller: name,
		intervalMs,
		maxBackoffMs,
	});

	if (runImmediately) {
		void tick();
	} else {
		schedule(intervalMs);
	}

	return {
		async stop(): Promise<void> {
			stopped = true;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			await running;
			logger.info(`Polling stopped: ${name}`, { ...context, poller: name });
		},
	};
}
