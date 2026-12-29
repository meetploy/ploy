import type { SandboxLogger } from "./log.js";
import type { RuntimeStartCheck, SandboxRuntime } from "./runtime.js";
import type { SandboxStartCheck } from "@meetploy/shared";

/** How long an answer is kept, a bad one too, counted from the question. */
export const START_CHECK_KEEP_MS = 60_000;

/**
 * How long a no is kept when the provider only did not answer in time, counted
 * from the question. One slow answer says little about the next minute.
 */
export const START_CHECK_TIMEOUT_KEEP_MS = 5000;

/**
 * Longest wait for the provider. The worker binding allows 1750 ms in all, so
 * this leaves time for authorization and the way there and back.
 */
export const START_CHECK_TIMEOUT_MS = 1250;

/**
 * Answers whether the provider could start a sandbox now, for callers that ask
 * just that. Launches never read it: a wrong no must not close starts.
 *
 * Questions within a minute share one call to the provider, or within a few
 * seconds when it did not answer in time. The answer is kept in memory, so
 * every copy of the service has its own.
 */
export class StartCheck {
	private latest?: {
		askedAt: number;
		keepMs: number;
		answer: Promise<SandboxStartCheck>;
	};
	private logged: string | undefined;

	public constructor(
		private readonly runtime: SandboxRuntime,
		private readonly logger: SandboxLogger,
	) {}

	public ask(): Promise<SandboxStartCheck> {
		const now = performance.now();
		if (!this.latest || now - this.latest.askedAt >= this.latest.keepMs) {
			const latest = {
				askedAt: now,
				keepMs: START_CHECK_KEEP_MS,
				answer: this.askInTime(() => {
					latest.keepMs = START_CHECK_TIMEOUT_KEEP_MS;
				}),
			};
			this.latest = latest;
		}
		return this.latest.answer;
	}

	private async askInTime(onTimeout: () => void): Promise<SandboxStartCheck> {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<RuntimeStartCheck>((resolve) => {
			timer = setTimeout(() => {
				onTimeout();
				resolve({
					canStart: false,
					reason: "unreachable",
					detail: `no answer within ${String(START_CHECK_TIMEOUT_MS)} ms`,
				});
				controller.abort();
			}, START_CHECK_TIMEOUT_MS);
		});
		const check = await Promise.race([
			this.askRuntime(controller.signal),
			timeout,
		]);
		clearTimeout(timer);
		this.logChange(check);
		return check.canStart
			? { canStart: true }
			: { canStart: false, reason: check.reason };
	}

	private async askRuntime(signal: AbortSignal): Promise<RuntimeStartCheck> {
		try {
			if (this.runtime.checkStart) {
				return await this.runtime.checkStart(signal);
			}
			return (await this.runtime.isAvailable())
				? { canStart: true }
				: {
						canStart: false,
						reason: "unreachable",
						detail: "provider not available",
					};
		} catch (error) {
			return {
				canStart: false,
				reason: "unreachable",
				detail: error instanceof Error ? error.name : "unknown error",
			};
		}
	}

	private logChange(check: RuntimeStartCheck): void {
		const problem = check.canStart
			? undefined
			: `${check.reason}: ${check.detail}`;
		if (problem === this.logged) {
			return;
		}
		this.logged = problem;
		if (check.canStart) {
			this.logger.info("Sandbox provider can start sandboxes again", {
				provider: this.runtime.name,
			});
		} else {
			this.logger.warn("Sandbox provider cannot start sandboxes", {
				provider: this.runtime.name,
				reason: check.reason,
				detail: check.detail,
			});
		}
	}
}
