import { db } from "@meetploy/db";
import { runBackgroundTask, runProjectWork } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { startPollingLoop } from "@meetploy/tools";

import { deleteExpiredEntries } from "./routes/state.js";

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Deletes the expired entries of every state in which a project with request
 * logs off let one expire. Several brokers may do this at the same time.
 */
export async function clearExpiredStateEntries(): Promise<void> {
	const states = await db.query.state.findMany({
		where: { clearExpired: true },
		columns: { id: true },
	});
	for (const { id } of states) {
		await runProjectWork(true, async () => {
			try {
				await deleteExpiredEntries(id);
			} catch (error) {
				logger.warn("Could not delete expired state entries", { error });
			}
		});
	}
}

/** Sweeps now and every hour, until the process ends. */
export function startStateSweeper(): void {
	startPollingLoop({
		name: "expired-state-entries",
		intervalMs: SWEEP_INTERVAL_MS,
		runImmediately: true,
		poll: () =>
			runBackgroundTask(
				{ serviceName: "ploy-broker", action: "clear-expired-state" },
				clearExpiredStateEntries,
			),
	});
}
