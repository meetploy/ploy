// Runtime off switch of the Next.js ISR cache. The broker is one shared
// replica serving every tenant's queues, workflows, crons, timers, state and
// cache, so turning ISR off must not restart it. The switch is a file (in
// production a ConfigMap key mounted into the broker) that is polled in
// process: a missing file falls back to the `NEXTJS_CACHE_DISABLED` startup
// default (normally unset, so enabled), `true` or `1` disables the cache, any
// other content enables it. A read error keeps the last known value.
//
// Re-enabling raises the global staleBefore marker, so nothing cached before
// or during the off period is served as fresh. Until that bump succeeds the
// cache stays off (every call answers a miss), so a Redis outage at that
// moment can never let an old entry through. Turning the cache off raises the
// marker as well (retried until it succeeds), so a broker that starts with the
// cache enabled after a restart or an env change, where no in-process
// re-enable happens, still serves nothing from before the off period as
// fresh; and while it is off, a revalidation is already covered.

import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { logger } from "@meetploy/logger";

import { parseNextjsCacheDisabled } from "./routes/nextjs-cache-scripts.js";

export const NEXTJS_CACHE_SWITCH_FILE = "/etc/ploy/nextjs-cache/disabled";
export const NEXTJS_CACHE_SWITCH_POLL_MS = 5_000;

export interface NextjsCacheSwitchOptions {
	/** Value used while the file is missing (`NEXTJS_CACHE_DISABLED`). */
	defaultDisabled: boolean;
	/** The switch file; `NEXTJS_CACHE_DISABLED_FILE` overrides the default. */
	path?: string;
	pollMs?: number;
	/** Raises the global staleBefore marker; must reject when it failed. */
	onEnable: () => Promise<unknown>;
	/**
	 * Raises the same marker when the cache goes off (retried every poll until
	 * it succeeds), so a broker that later starts with the cache enabled, after
	 * a restart or an env change, still serves nothing from before the off
	 * period as fresh. Must reject when it failed.
	 */
	onDisable?: () => Promise<unknown>;
	read?: (path: string) => Promise<string>;
	/** The one synchronous read at startup, so the file holds from the start. */
	readSync?: (path: string) => string;
}

type ReadResult =
	| { kind: "value"; disabled: boolean }
	| { kind: "missing" }
	| { kind: "error"; error: string };

function classify(read: () => string): ReadResult {
	try {
		return { kind: "value", disabled: parseNextjsCacheDisabled(read()) };
	} catch (error) {
		return classifyError(error);
	}
}

function classifyError(error: unknown): ReadResult {
	if (
		error &&
		typeof error === "object" &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	) {
		return { kind: "missing" };
	}
	return {
		kind: "error",
		error: error instanceof Error ? error.message : String(error),
	};
}

export class NextjsCacheSwitch {
	public readonly path: string;
	private readonly pollMs: number;
	private readonly read: (path: string) => Promise<string>;
	/** What the operator asked for. */
	private requested: boolean;
	/** A re-enable whose staleBefore bump has not succeeded yet. */
	private bumpPending = false;
	/** The marker was raised after the cache last went off. */
	private offMarked = false;
	private polling: Promise<void> | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;

	public constructor(private readonly options: NextjsCacheSwitchOptions) {
		this.path = options.path ?? NEXTJS_CACHE_SWITCH_FILE;
		this.pollMs = options.pollMs ?? NEXTJS_CACHE_SWITCH_POLL_MS;
		this.read = options.read ?? ((path) => readFile(path, "utf8"));
		const readSync =
			options.readSync ?? ((path: string) => readFileSync(path, "utf8"));
		const initial = classify(() => readSync(this.path));
		this.requested =
			initial.kind === "value" ? initial.disabled : options.defaultDisabled;
		if (initial.kind === "error") {
			this.logUnreadable(initial.error);
		}
	}

	/** True while the cache must answer every call with a miss. */
	public disabled(): boolean {
		return this.requested || this.bumpPending;
	}

	/**
	 * True while the cache is off and the global staleBefore marker was raised
	 * after it went off. No entry has been written since, so every stored entry
	 * already reads as stale: a revalidation needs no write to take effect.
	 */
	public revalidationsCovered(): boolean {
		return this.disabled() && this.offMarked;
	}

	/** Reads the file once; concurrent calls share one read. */
	public poll(): Promise<void> {
		this.polling ??= this.pollOnce().finally(() => {
			this.polling = undefined;
		});
		return this.polling;
	}

	/** Reads the file now and then every `pollMs`; returns the stop function. */
	public start(): () => Promise<void> {
		void this.poll();
		this.timer = setInterval(() => void this.poll(), this.pollMs);
		this.timer.unref();
		return async () => {
			clearInterval(this.timer);
			this.timer = undefined;
			await this.polling;
		};
	}

	private async readSwitch(): Promise<ReadResult> {
		try {
			return {
				kind: "value",
				disabled: parseNextjsCacheDisabled(await this.read(this.path)),
			};
		} catch (error) {
			return classifyError(error);
		}
	}

	private logUnreadable(error: string): void {
		logger.warn("nextjs_cache_switch_unreadable", {
			event: "nextjs_cache_switch_unreadable",
			path: this.path,
			error,
			disabled: this.requested,
		});
	}

	private async pollOnce(): Promise<void> {
		const result = await this.readSwitch();
		if (result.kind === "error") {
			this.logUnreadable(result.error);
		} else {
			const next =
				result.kind === "value"
					? result.disabled
					: this.options.defaultDisabled;
			if (next !== this.requested) {
				this.requested = next;
				this.bumpPending = !next;
				if (next) {
					this.offMarked = false;
				}
				logger.warn("nextjs_cache_switch", {
					event: "nextjs_cache_switch",
					disabled: next,
					source: result.kind === "value" ? "file" : "default",
					path: this.path,
				});
			}
		}
		if (!this.requested && this.bumpPending) {
			await this.bumpStaleBefore();
		} else if (this.requested && !this.offMarked) {
			await this.markOffPeriod();
		}
	}

	private async bumpStaleBefore(): Promise<void> {
		try {
			const staleBefore = await this.options.onEnable();
			this.bumpPending = false;
			this.offMarked = false;
			logger.warn("nextjs_cache_reenabled", {
				event: "nextjs_cache_reenabled",
				staleBefore,
			});
		} catch (error) {
			logger.error("nextjs_cache_reenable_pending", {
				event: "nextjs_cache_reenable_pending",
				error: error instanceof Error ? error.message : String(error),
				retryMs: this.pollMs,
			});
		}
	}

	private async markOffPeriod(): Promise<void> {
		if (!this.options.onDisable) {
			return;
		}
		try {
			const staleBefore = await this.options.onDisable();
			// The switch may have flipped while the marker was written.
			this.offMarked = this.requested;
			logger.warn("nextjs_cache_off_marked", {
				event: "nextjs_cache_off_marked",
				staleBefore,
			});
		} catch (error) {
			logger.warn("nextjs_cache_off_mark_pending", {
				event: "nextjs_cache_off_mark_pending",
				error: error instanceof Error ? error.message : String(error),
				retryMs: this.pollMs,
			});
		}
	}
}

/**
 * The switch for this process: file path, poll interval and env default.
 * `markStale` raises the global staleBefore marker; it runs when the cache
 * goes off and again when it comes back on.
 */
export function createNextjsCacheSwitch(
	env: Record<string, string | undefined>,
	markStale: () => Promise<unknown>,
	read?: (path: string) => Promise<string>,
	readSync?: (path: string) => string,
): NextjsCacheSwitch {
	const pollMs = Number(env.NEXTJS_CACHE_SWITCH_POLL_MS);
	return new NextjsCacheSwitch({
		defaultDisabled: parseNextjsCacheDisabled(env.NEXTJS_CACHE_DISABLED),
		path: env.NEXTJS_CACHE_DISABLED_FILE?.trim() || undefined,
		pollMs: Number.isSafeInteger(pollMs) && pollMs > 0 ? pollMs : undefined,
		onEnable: markStale,
		onDisable: markStale,
		read,
		readSync,
	});
}
