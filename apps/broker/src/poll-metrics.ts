import { recordPlatformOperation } from "@meetploy/instrumentation";

/** Counts every settled poll, including successful empty polls; errors still propagate. */
export async function measureBrokerPoll<T>(
	kind: "cron_poll" | "workflow_poll" | "queue_poll" | "timer_poll",
	poll: () => Promise<T>,
): Promise<T> {
	try {
		const result = await poll();
		recordPlatformOperation(kind, "success");
		return result;
	} catch (error) {
		recordPlatformOperation(kind, "failure");
		throw error;
	}
}
