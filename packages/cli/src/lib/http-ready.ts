/**
 * Wait until an HTTP endpoint answers.
 *
 * Any response counts as ready — a 404 still means the dev server is
 * listening. Returns null when the timeout elapses first.
 */
export async function waitForHttpReady(
	url: string,
	options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<Response | null> {
	const timeoutMs = options.timeoutMs ?? 120_000;
	const intervalMs = options.intervalMs ?? 500;
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		try {
			// eslint-disable-next-line no-await-in-loop
			return await fetch(url, { signal: AbortSignal.timeout(intervalMs * 20) });
		} catch {
			// Not listening yet
		}
		// eslint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}

	return null;
}
