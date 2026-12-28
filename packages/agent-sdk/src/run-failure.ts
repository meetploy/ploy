import type { PloyEnv } from "@/types.js";

/**
 * How a failed run stays closed.
 *
 * Ploy may send the same workflow call again although the run already failed:
 * after its own temporary errors, or when the reply got lost. By then the
 * execution is recorded as failed for good, so a repeated call can do things
 * twice but never finish the run. The failure is therefore noted before
 * anybody is told, and a repeated call only finishes the closing.
 */

const TAG = "[@meetploy/agent-sdk]";
const PREFIX = "agent:failed:";
/** Far longer than Ploy repeats a call. */
const KEEP_SECONDS = 24 * 60 * 60;
const MAX_TRIES = 4;

export interface RunFailure {
	error: string;
	/** Whether `onRunError` returned, so that it is not called again. */
	isReported: boolean;
	/** Whether the run took its message from the queue. */
	hasMessage: boolean;
}

/** Ends a repeated call of a run that failed before. */
export class RunFailedEarlier extends Error {
	public constructor(public readonly failure: RunFailure) {
		super(failure.error);
		this.name = "RunFailedEarlier";
	}
}

/**
 * Try a few times, with the same waits as between the tries of a step. These
 * parts are no steps, because Ploy would run the failed step again before them.
 * Returns undefined when nothing worked.
 */
export async function tryRepeatedly<T>(
	part: string,
	run: () => Promise<T>,
): Promise<T | undefined> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await run();
		} catch (err) {
			if (attempt === MAX_TRIES) {
				// eslint-disable-next-line no-console
				console.error(TAG, `could not ${part}`, {
					error: err instanceof Error ? err.message : String(err),
				});
				return undefined;
			}
			await new Promise((resolve) => {
				setTimeout(resolve, 1000 * 2 ** (attempt - 1));
			});
		}
	}
}

/**
 * The failure an earlier call of this execution noted. When the state does not
 * answer, the run goes on: failing here would end a run that is fine.
 */
export async function loadFailure(
	env: PloyEnv,
	execution: string,
): Promise<RunFailure | null> {
	const raw = await tryRepeatedly("check for an earlier failure", () =>
		env.PLOY_AGENT_STATE.get(PREFIX + execution),
	);
	return raw ? (JSON.parse(raw) as RunFailure) : null;
}

export async function saveFailure(
	env: PloyEnv,
	execution: string,
	failure: RunFailure,
): Promise<void> {
	await tryRepeatedly("note a failure", () =>
		env.PLOY_AGENT_STATE.put(PREFIX + execution, JSON.stringify(failure), {
			expirationTtl: KEEP_SECONDS,
		}),
	);
}

/**
 * The error to end the workflow with. Ploy takes its own temporary errors as a
 * reason to send the call again; this run is over, so they become plain ones.
 */
export function toFinalError(error: Error): Error {
	if (error instanceof RunFailedEarlier) {
		return new Error(error.failure.error);
	}
	return error.name === "PloyServiceUnavailableError"
		? new Error(error.message, { cause: error })
		: error;
}
