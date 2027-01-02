import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { LIFECYCLE_WAIT_MS, SandboxManager } from "./manager.js";

import type { SandboxStore } from "./manager.js";
import type { SandboxRuntime } from "./runtime.js";

const scope = {
	organizationId: "org",
	projectId: "project",
	bindingName: "SANDBOX",
	externalId: "task",
};
const pause = async (ms: number) =>
	await new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

/** A store whose lock another instance may hold; `work` is what a holder does. */
function setup(other: { isHolding: boolean }, work = async () => {}) {
	const store = {
		withLifecycleLock: async (_scope, run, { waitUntil = 0 } = {}) => {
			while (other.isHolding) {
				if (Date.now() >= waitUntil) {
					throw new Error("in progress; retry later");
				}
				await pause(500);
			}
			return await run();
		},
		find: async () => {
			await work();
			return null;
		},
		create: async () => {
			throw new Error("unused");
		},
		update: async () => {
			throw new Error("unused");
		},
		touch: async () => {},
	} satisfies SandboxStore;
	return new SandboxManager({
		store,
		runtime: {} as SandboxRuntime,
		prepareLaunch: async () => ({ env: {} }),
	});
}

/** How a build release ended and after how long. */
async function timed(manager: SandboxManager) {
	const startedAt = Date.now();
	const outcome = await manager
		.releaseBuild({ ...scope, externalId: "ploy-build:branch" })
		.then(
			() => "done",
			() => "refused",
		);
	return { outcome, ms: Date.now() - startedAt };
}

test("queued callers wait for another instance once, not one after another", async () => {
	const manager = setup({ isHolding: true });
	const first = Array.from({ length: 5 }, () => timed(manager));
	await vi.advanceTimersByTimeAsync(10_000);
	const late = timed(manager);
	await vi.advanceTimersByTimeAsync(60_000);
	for (const { outcome, ms } of await Promise.all([...first, late])) {
		expect(outcome).toBe("refused");
		expect(ms).toBeLessThanOrEqual(LIFECYCLE_WAIT_MS + 500);
	}
});

test("queued callers all succeed if the other instance ends in time", async () => {
	const other = { isHolding: true };
	const manager = setup(other);
	const callers = Array.from({ length: 5 }, () => timed(manager));
	await vi.advanceTimersByTimeAsync(15_000);
	other.isHolding = false;
	await vi.advanceTimersByTimeAsync(1000);
	expect((await Promise.all(callers)).map((c) => c.outcome)).toEqual(
		Array.from({ length: 5 }, () => "done"),
	);
});

test("long work of this instance is waited for, as before", async () => {
	const manager = setup({ isHolding: false }, async () => {
		await pause(LIFECYCLE_WAIT_MS * 2);
	});
	const callers = [timed(manager), timed(manager)];
	await vi.advanceTimersByTimeAsync(LIFECYCLE_WAIT_MS * 5);
	expect((await Promise.all(callers)).map((c) => c.outcome)).toEqual([
		"done",
		"done",
	]);
});
