import { logger } from "@meetploy/logger";

/**
 * Runs `work` and calls `renew` every `intervalMs` until it ends, so that no
 * broker takes the work for abandoned while this one is still at it. A broker
 * that exits stops renewing, and its claim runs out.
 */
export async function withRenewedClaim<T>(
	intervalMs: number,
	renew: () => Promise<unknown>,
	work: () => Promise<T>,
): Promise<T> {
	let renewal: Promise<unknown> = Promise.resolve();
	const timer = setInterval(() => {
		renewal = renewal.then(renew).catch((error: unknown) => {
			logger.warn("Renewing a claim failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}, intervalMs);
	try {
		return await work();
	} finally {
		clearInterval(timer);
		await renewal;
	}
}
