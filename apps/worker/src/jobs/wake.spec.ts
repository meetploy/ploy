import { describe, expect, it } from "vitest";

import { requestJobRun, waitForJobRun } from "./wake.js";

const LONG_MS = 60_000;

async function elapsed(run: () => Promise<void>): Promise<number> {
	const start = Date.now();
	await run();
	return Date.now() - start;
}

describe("waitForJobRun", () => {
	it("ends a running wait when a run is requested", async () => {
		const stop = new AbortController();
		const wait = waitForJobRun("edge-tls-sync", LONG_MS, stop.signal);
		requestJobRun("edge-tls-sync");
		expect(await elapsed(() => wait)).toBeLessThan(1_000);
	});

	it("skips the next wait for a request made while the job was running", async () => {
		const stop = new AbortController();
		requestJobRun("edge-tls-sync");
		requestJobRun("edge-tls-sync");
		expect(
			await elapsed(() => waitForJobRun("edge-tls-sync", LONG_MS, stop.signal)),
		).toBeLessThan(1_000);

		const second = waitForJobRun("edge-tls-sync", 50, stop.signal);
		expect(await elapsed(() => second)).toBeGreaterThanOrEqual(45);
	});

	it("only wakes the requested job", async () => {
		const stop = new AbortController();
		const other = waitForJobRun("edge-tls-issuance", 50, stop.signal);
		requestJobRun("edge-tls-sync");
		expect(await elapsed(() => other)).toBeGreaterThanOrEqual(45);
		await waitForJobRun("edge-tls-sync", LONG_MS, stop.signal);
	});

	it("returns when the worker stops", async () => {
		const stop = new AbortController();
		const wait = waitForJobRun("edge-tls-sync", LONG_MS, stop.signal);
		stop.abort();
		expect(await elapsed(() => wait)).toBeLessThan(1_000);
	});
});
