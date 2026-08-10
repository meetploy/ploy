import { defaultLogger, type SandboxLogger } from "./log.js";

import type { SandboxManager } from "./manager.js";

export interface IdleSweeperOptions {
	/** How often to scan for idle sandboxes. */
	intervalMs: number;
	logger?: SandboxLogger;
}

/**
 * Periodically suspend idle sandboxes (control plane only). Returns a function
 * that stops the sweeper. The interval is unref'd so it never keeps the process
 * alive on its own. Intentionally not started by the emulator: idle suspension
 * is a production concern and the emulator's in-memory store has no `listIdle`.
 */
export function startSandboxIdleSweeper(
	manager: SandboxManager,
	options: IdleSweeperOptions,
): () => void {
	const logger = options.logger ?? defaultLogger;
	const timer = setInterval(() => {
		void manager
			.suspendIdle()
			.then((count) => {
				if (count > 0) {
					logger.info("Idle sweep suspended sandboxes", { count });
				}
			})
			.catch((error: unknown) => {
				logger.error("Idle sweep failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}, options.intervalMs);
	timer.unref?.();
	return () => clearInterval(timer);
}
