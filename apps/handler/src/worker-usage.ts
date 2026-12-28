import { channel } from "node:diagnostics_channel";

/**
 * Joins a user worker's resource usage onto the dispatcher request that
 * invoked it.
 *
 * A request served by a user worker produces two tail events: one for the
 * dispatcher and one for the user worker, which arrive at different entrypoints
 * of the tail worker. They are joined by the attempt ID the dispatcher passes
 * to the user worker in `X-Ploy-Attempt-Id` and announces in its own logs. The
 * user worker's event carries the customer's CPU time; the dispatcher's event
 * carries the request as the client saw it. Both events are delivered to the
 * same tail worker isolate, in either order.
 */

export interface WorkerUsage {
	cpuTime: number;
	wallTime: number;
	outcome?: string;
}

/**
 * Usage is reported under the project as well as the attempt: the project
 * always comes from the handler, while a worker can put any attempt ID into
 * the headers of a call to a platform service.
 */
export function workerUsageKey(projectId: string, attemptId: string): string {
	return `${projectId}/${attemptId}`;
}

interface Entry {
	usage: WorkerUsage;
	recordedAt: number;
}

// Logged by the dispatcher right before it invokes a user worker, with the
// key under which that worker's usage is reported.
export const USER_WORKER_ATTEMPT_MARKER = "__ployUserWorkerAttempt";
// On this channel the handler tells the tail which project a call to a platform
// service came from. Unlike a console line, it is not printed.
export const SCOPED_CALL_CHANNEL = "ploy:scoped-call";
const scopedCalls = channel(SCOPED_CALL_CHANNEL);

export function announceScopedCall(projectId: string): void {
	scopedCalls.publish({ projectId });
}

// How long a dispatcher event waits for its user worker's event. The user
// worker's event normally arrives first; it can trail the dispatcher's while
// the user worker's waitUntil() tasks finish.
export const USER_WORKER_USAGE_WAIT_MS = 30_000;

// workerd only accepts handlers as named exports of a worker module, so
// constants the tail worker shares live here rather than in tail.ts.
export const USAGE_TTL_MS = 120_000;
export const MAX_USAGE_ENTRIES = 10_000;

export class WorkerUsageCorrelator {
	private readonly entries = new Map<string, Entry>();
	private readonly waiters = new Map<
		string,
		((usage: WorkerUsage) => void)[]
	>();

	public constructor(private readonly now: () => number = Date.now) {}

	/** Adds usage reported for `attemptId`; several reports are summed. */
	public record(attemptId: string, usage: WorkerUsage): void {
		const pending = this.waiters.get(attemptId);
		if (pending) {
			this.waiters.delete(attemptId);
			for (const resolve of pending) {
				resolve(usage);
			}
			return;
		}
		this.prune();
		const existing = this.entries.get(attemptId);
		this.entries.set(attemptId, {
			usage: existing ? mergeUsage(existing.usage, usage) : usage,
			recordedAt: this.now(),
		});
	}

	/**
	 * Returns and forgets the usage for `attemptId`, waiting up to `timeoutMs`
	 * for it to be recorded. Resolves undefined on timeout.
	 */
	public take(
		attemptId: string,
		timeoutMs: number,
	): Promise<WorkerUsage | undefined> {
		const entry = this.entries.get(attemptId);
		if (entry) {
			this.entries.delete(attemptId);
			return Promise.resolve(entry.usage);
		}
		return new Promise((resolve) => {
			const waiter = (usage: WorkerUsage) => {
				clearTimeout(timer);
				resolve(usage);
			};
			const timer = setTimeout(() => {
				const remaining = this.waiters
					.get(attemptId)
					?.filter((candidate) => candidate !== waiter);
				if (remaining?.length) {
					this.waiters.set(attemptId, remaining);
				} else {
					this.waiters.delete(attemptId);
				}
				resolve(undefined);
			}, timeoutMs);
			this.waiters.set(attemptId, [
				...(this.waiters.get(attemptId) ?? []),
				waiter,
			]);
		});
	}

	public get size(): number {
		return this.entries.size;
	}

	private prune(): void {
		const cutoff = this.now() - USAGE_TTL_MS;
		for (const [attemptId, entry] of this.entries) {
			if (entry.recordedAt >= cutoff && this.entries.size < MAX_USAGE_ENTRIES) {
				break;
			}
			this.entries.delete(attemptId);
		}
	}
}

function mergeUsage(a: WorkerUsage, b: WorkerUsage): WorkerUsage {
	return {
		cpuTime: a.cpuTime + b.cpuTime,
		wallTime: Math.max(a.wallTime, b.wallTime),
		outcome: a.outcome && a.outcome !== "ok" ? a.outcome : b.outcome,
	};
}
