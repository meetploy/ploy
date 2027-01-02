import { afterEach, beforeEach, expect, test, vi } from "vitest";

const { acquireLock, findLocks, releaseLock, renewLock } = vi.hoisted(() => ({
	acquireLock: vi.fn(),
	findLocks: vi.fn(),
	releaseLock: vi.fn(),
	renewLock: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	acquireLock,
	db: { query: { lock: { findMany: findLocks } } },
	releaseLock,
	renewLock,
}));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { startBackgroundWork } = await import("./background-work.js");

let work: ReturnType<typeof startBackgroundWork>;
const job = vi.fn(async () => 0);

beforeEach(() => {
	vi.useFakeTimers();
	job.mockClear();
	findLocks.mockReset().mockResolvedValue([]);
	acquireLock.mockReset().mockResolvedValue("owner");
	renewLock.mockReset().mockResolvedValue(true);
	releaseLock.mockReset().mockResolvedValue(undefined);
	work = startBackgroundWork();
	work.every("job", 1000, job);
});
afterEach(async () => {
	await work.stop();
	await work.release();
	vi.useRealTimers();
});

/** Whether the job runs within the next `ms`. */
async function runsWithin(ms: number) {
	job.mockClear();
	await vi.advanceTimersByTimeAsync(ms);
	return job.mock.calls.length > 0;
}

test("a short database outage stops nothing, a long one only until it ends", async () => {
	expect(await runsWithin(5000)).toBe(true);
	renewLock.mockRejectedValue(new Error("database unreachable"));
	expect(await runsWithin(50_000)).toBe(true);
	await vi.advanceTimersByTimeAsync(10_000);
	// The stored lease may have expired, so another instance may work by now.
	expect(await runsWithin(60_000)).toBe(false);
	renewLock.mockResolvedValue(true);
	expect(await runsWithin(21_000)).toBe(true);
});

test("a lease taken over by another instance stops the jobs", async () => {
	expect(await runsWithin(5000)).toBe(true);
	renewLock.mockResolvedValue(false);
	acquireLock.mockResolvedValue(null);
	await vi.advanceTimersByTimeAsync(20_000);
	expect(await runsWithin(60_000)).toBe(false);
	acquireLock.mockResolvedValue("new owner");
	expect(await runsWithin(21_000)).toBe(true);
});

test("a database that is away at the start is asked again", async () => {
	acquireLock.mockRejectedValueOnce(new Error("database unreachable"));
	const late = startBackgroundWork("late");
	const lateJob = vi.fn(async () => 0);
	late.every("job", 1000, lateJob);
	await vi.advanceTimersByTimeAsync(19_000);
	expect(lateJob).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(3000);
	expect(lateJob).toHaveBeenCalled();
	await late.stop();
	await late.release();
});

test("after stop no job starts, the running one ends, and the lease stays", async () => {
	let finish!: () => void;
	job.mockImplementationOnce(
		async () =>
			await new Promise<number>((resolve) => {
				finish = () => resolve(0);
			}),
	);
	await vi.advanceTimersByTimeAsync(3000);
	expect(job).toHaveBeenCalledTimes(1);
	let hasStopped = false;
	const stopped = work.stop().then(() => (hasStopped = true));
	await vi.advanceTimersByTimeAsync(30_000);
	expect(hasStopped).toBe(false);
	finish();
	await stopped;
	await vi.advanceTimersByTimeAsync(100_000);
	expect(job).toHaveBeenCalledTimes(1);
	expect(renewLock.mock.calls.length).toBeGreaterThanOrEqual(6);
	expect(releaseLock).not.toHaveBeenCalled();
	await work.release();
	expect(releaseLock).toHaveBeenCalledWith("sandbox:background", "owner");
});

test("a draining instance marks itself until it is released, also after an outage", async () => {
	const draining = expect.stringMatching(/^sandbox:background:draining:/);
	acquireLock.mockRejectedValueOnce(new Error("database unreachable"));
	await work.stop();
	acquireLock.mockClear();
	await vi.advanceTimersByTimeAsync(20_000);
	expect(acquireLock).toHaveBeenCalledWith(draining, 1);
	renewLock.mockClear();
	await vi.advanceTimersByTimeAsync(20_000);
	expect(renewLock).toHaveBeenCalledWith(draining, "owner");
	await work.release();
	expect(releaseLock).toHaveBeenCalledWith(draining, "owner");
	renewLock.mockClear();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(renewLock).not.toHaveBeenCalled();
});

test("a job whose check for draining instances outlasts stop never starts", async () => {
	let answer!: (rows: []) => void;
	findLocks.mockReturnValueOnce(
		new Promise<[]>((resolve) => {
			answer = resolve;
		}),
	);
	await vi.advanceTimersByTimeAsync(1000);
	expect(findLocks).toHaveBeenCalledTimes(1);
	const stopped = work.stop();
	answer([]);
	await stopped;
	expect(job).not.toHaveBeenCalled();
});
