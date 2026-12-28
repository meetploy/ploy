import { inspectRuntimeState, isStoppable, runOf } from "./inspection.js";

import type { SandboxLogger } from "./log.js";
import type { SandboxStore } from "./manager.js";
import type { SandboxRuntime } from "./runtime.js";
import type { SandboxScope, SandboxStopResult } from "@meetploy/shared";

/**
 * Stops the machine if it still is in `run`; its files survive. Runs under the
 * lifecycle lock. A command does not take that lock while the machine runs, so
 * the record is moved to "stopped" first, on condition that it was not used:
 * either a command came before and the stop is refused, or the command sees the
 * status (`runs.touch`) and waits for the lock.
 */
export async function stopRun(
	scope: SandboxScope,
	run: string,
	{
		store,
		runtime,
		logger,
	}: {
		store: Pick<SandboxStore, "find" | "runs">;
		runtime: SandboxRuntime;
		logger: SandboxLogger;
	},
): Promise<SandboxStopResult> {
	const record = await store.find(scope);
	if (!record || record.status === "destroyed") {
		return { outcome: "not_found" };
	}
	if (!store.runs || !isStoppable(record)) {
		return { outcome: "refused" };
	}
	if (!record.containerId) {
		return { outcome: "not_found" };
	}
	const handle = record.containerId;
	const state = await inspectRuntimeState(runtime, handle);
	switch (state) {
		case "stopped":
			return { outcome: "already_stopped" };
		case "missing":
		case "destroyed":
			return { outcome: "not_found" };
		case "transitioning":
			// Under the lock nothing starts it, so one that Ploy stopped is stopping.
			return { outcome: record.status === "running" ? "refused" : "accepted" };
		case "unknown":
			return { outcome: "unclear" };
	}
	if (
		run !== runOf(record) ||
		!(await store.runs.moveStatus(record.id, record.status, "stopped", {
			lastActiveAt: record.lastActiveAt,
		}))
	) {
		return { outcome: "refused" };
	}
	try {
		await runtime.stop(handle);
		logger.info("Sandbox stopped by its app", { sandboxId: record.id });
		return { outcome: "accepted" };
	} catch (error) {
		const after = await inspectRuntimeState(runtime, handle);
		if (after === "stopped" || after === "transitioning") {
			return { outcome: "accepted" };
		}
		// As if nobody had asked: the idle time goes on where it was.
		await store.runs.moveStatus(record.id, "stopped", "running");
		// The provider's own text stays out of the log.
		logger.warn("Sandbox stop is unclear", {
			sandboxId: record.id,
			state: after,
			error: error instanceof Error ? error.name : "unknown",
		});
		return { outcome: "unclear" };
	}
}
