import { logger } from "@meetploy/logger";

const RENEWAL_RETRY_MS = 2_000;

/**
 * Runs `work` and calls `renew` every `intervalMs` until it ends, so that no
 * broker takes the work for abandoned while this one is still at it. A failed
 * renewal is repeated shortly after, because the claim is running out. A broker
 * that exits stops renewing, and its claim runs out.
 */
export async function withRenewedClaim<T>(
	intervalMs: number,
	renew: () => Promise<unknown>,
	work: () => Promise<T>,
): Promise<T> {
	let ended = false;
	let renewal: Promise<void> | undefined;

	async function renewUntilDone(): Promise<void> {
		while (!ended) {
			try {
				await renew();
				return;
			} catch (error) {
				logger.warn("Renewing a claim failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				await new Promise((resolve) => setTimeout(resolve, RENEWAL_RETRY_MS));
			}
		}
	}

	const timer = setInterval(() => {
		renewal ??= renewUntilDone().finally(() => (renewal = undefined));
	}, intervalMs);
	try {
		return await work();
	} finally {
		ended = true;
		clearInterval(timer);
		await renewal;
	}
}
