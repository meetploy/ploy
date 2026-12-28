/** Work a poll started without awaiting it, so a shutdown can wait for it. */
export class InFlightWork {
	private readonly running = new Set<Promise<unknown>>();

	public track(work: Promise<unknown>): void {
		const tracked = work.finally(() => this.running.delete(tracked));
		this.running.add(tracked);
	}

	/** Resolves once nothing is running, including work added meanwhile. */
	public async settled(): Promise<void> {
		while (this.running.size > 0) {
			await Promise.allSettled(this.running);
		}
	}
}

/** Stops claiming at once; resolves when the running poll has ended. */
export type StopPolling = (options?: {
	/** Also wait for the runs and deliveries the loop has started. */
	waitForWork?: boolean;
}) => Promise<void>;
