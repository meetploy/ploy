import { vi } from "vitest";

/**
 * Holds the answer of a mocked handler call back until `answer` is called, and
 * lets the time between two renewals of its claim pass on demand. With
 * `clockOffMs` the clock of this process differs from the database's.
 */
export function mockLongWork(renewalMs: number, clockOffMs = 0) {
	vi.useFakeTimers({
		toFake: [
			"setInterval",
			"clearInterval",
			"performance",
			...(clockOffMs === 0 ? [] : (["Date"] as const)),
		],
		now: Date.now() + clockOffMs,
	});
	let answer: (body: { success: boolean }) => void = () => undefined;
	const response = new Promise<Response>((resolve) => {
		answer = (body) => resolve(Response.json(body));
	});
	return {
		response,
		answer,
		/** A renewal is not awaited by the work, so this gives it time to end. */
		async passRenewal() {
			await vi.advanceTimersByTimeAsync(renewalMs);
			await wait(1_000);
		},
		/** The end of a broker, as far as its claims are concerned. */
		stopBroker: () => vi.clearAllTimers(),
	};
}

export async function wait(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}
