import { logger } from "@meetploy/logger";

import { cleanupCustomerConsents } from "./repository-broker-customer.js";
import { cleanupRepositoryLeases } from "./repository-broker.js";

export function startRepositoryBrokerCleanup() {
	let running = false;
	const run = async () => {
		if (running) {
			return;
		}
		running = true;
		try {
			await cleanupCustomerConsents().catch(() =>
				logger.warn("Expired customer consents were not cleaned up"),
			);
			const result = await cleanupRepositoryLeases();
			if (result.pending) {
				logger.warn("Repository credential revocation remains pending", {
					pending: result.pending,
				});
			}
		} catch {
			logger.warn(
				"Repository credential cleanup unavailable; pending credentials remain fenced",
			);
		} finally {
			running = false;
		}
	};
	const timer = setInterval(() => {
		void run();
	}, 10000);
	timer.unref();
	void run();
	return () => clearInterval(timer);
}
