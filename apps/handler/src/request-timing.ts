// Sampled per-request phase timings, exposed as a Server-Timing header so the
// edge proxy can log them and an external client can read them. workerd only
// advances performance.now() across I/O, so durations measure waiting time on
// dependencies, not CPU time.

export const TIMING_REQUEST_HEADER = "Ploy-Timing";
export const DEFAULT_TIMING_SAMPLE_RATE = 0.01;

export type TimingPhase = "resolve" | "assets" | "invoke";

export interface RequestTimer {
	enter: (phase: TimingPhase) => void;
	describe: (phase: TimingPhase, description: string) => void;
	recordLoad: (durationMs: number) => void;
	serverTiming: () => string;
}

// workerd passes an unset `fromEnvironment` binding as null, not undefined.
export function timingSampleRate(raw: string | null | undefined): number {
	if (!raw?.trim()) {
		return DEFAULT_TIMING_SAMPLE_RATE;
	}
	const rate = Number(raw);
	if (!Number.isFinite(rate)) {
		return DEFAULT_TIMING_SAMPLE_RATE;
	}
	return Math.min(1, Math.max(0, rate));
}

export function shouldRecordTiming(
	request: Request,
	rate: number,
	random: () => number = Math.random,
): boolean {
	return request.headers.get(TIMING_REQUEST_HEADER) === "1" || random() < rate;
}

function formatDuration(ms: number): string {
	return Math.max(0, ms).toFixed(1);
}

export function createRequestTimer(
	now: () => number = () => performance.now(),
): RequestTimer {
	const started = now();
	const durations = new Map<TimingPhase, number>();
	const descriptions = new Map<TimingPhase, string>();
	let current: TimingPhase = "resolve";
	let currentStarted = started;
	let loadMs: number | undefined;

	const close = (at: number) => {
		durations.set(current, (durations.get(current) ?? 0) + at - currentStarted);
		currentStarted = at;
	};

	return {
		enter(phase) {
			close(now());
			current = phase;
		},
		describe(phase, description) {
			descriptions.set(phase, description);
		},
		recordLoad(durationMs) {
			loadMs = (loadMs ?? 0) + durationMs;
		},
		serverTiming() {
			const at = now();
			close(at);
			const entries: string[] = [];
			for (const phase of ["resolve", "assets", "invoke"] as const) {
				const duration = durations.get(phase);
				if (duration === undefined) {
					continue;
				}
				const description = descriptions.get(phase);
				entries.push(
					`ploy-${phase};dur=${formatDuration(duration)}${description ? `;desc=${description}` : ""}`,
				);
			}
			if (durations.has("invoke")) {
				entries.push(
					loadMs === undefined
						? "ploy-load;dur=0.0;desc=warm"
						: `ploy-load;dur=${formatDuration(loadMs)};desc=cold`,
				);
			}
			entries.push(`ploy-handler;dur=${formatDuration(at - started)}`);
			return entries.join(", ");
		},
	};
}

export function timeWorkerLoad<T>(
	timer: RequestTimer | undefined,
	load: () => Promise<T>,
): () => Promise<T> {
	if (!timer) {
		return load;
	}
	return async () => {
		const started = performance.now();
		try {
			return await load();
		} finally {
			timer.recordLoad(performance.now() - started);
		}
	};
}
