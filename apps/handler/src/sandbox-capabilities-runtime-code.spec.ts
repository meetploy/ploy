import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	SANDBOX_CAPABILITIES_PAUSE_MS,
	SANDBOX_CAPABILITIES_REFRESH_MS,
	SANDBOX_CAPABILITIES_REPEAT_WAIT_MS,
	SANDBOX_CAPABILITIES_RUNTIME_CODE,
	SANDBOX_CAPABILITIES_TIMEOUT_MS,
} from "./sandbox-capabilities-runtime-code.js";

type Answer = (signal: AbortSignal) => Promise<Response>;

/** A complete yes, as the sandbox service answers a listed organization. */
const YES: Answer = async () =>
	Response.json({ launchTtlSeconds: true, launchMachineType: true });
const NO_SIZES: Answer = async () =>
	Response.json({ launchTtlSeconds: true, launchMachineType: false });
/** A service from before the machine size existed. */
const OLD_SERVICE: Answer = async () =>
	Response.json({ launchTtlSeconds: true });
const REFUSED: Answer = async () => {
	throw new Error("connect ECONNREFUSED");
};
/** Answers after the delay, unless the question is given up before. */
const after =
	(ms: number, answer: Answer): Answer =>
	async (signal) =>
		await new Promise((resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason as Error));
			if (Number.isFinite(ms)) {
				setTimeout(() => resolve(answer(signal)), ms);
			}
		});
const HANGS = after(Infinity, YES);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
	vi.useRealTimers();
});

const pass = async (ms: number) => await vi.advanceTimersByTimeAsync(ms);

/** Evaluates the module once, as one loaded copy of a worker does. */
function loadCopy(answer: Answer) {
	const service = {
		answer,
		fetch: vi.fn(
			async (_url: string, init: { signal: AbortSignal }) =>
				await service.answer(init.signal),
		),
	};
	const timeLimits: number[] = [];
	const sandboxCapabilities = runInNewContext(
		`${SANDBOX_CAPABILITIES_RUNTIME_CODE.replaceAll(/^export /gm, "")}\nsandboxCapabilities;`,
		{
			Date,
			setTimeout,
			clearTimeout,
			AbortSignal: {
				timeout: (ms: number) => {
					const controller = new AbortController();
					timeLimits.push(ms);
					setTimeout(() => {
						controller.abort(new DOMException("timed out", "TimeoutError"));
					}, ms);
					return controller.signal;
				},
			},
		},
	) as (
		service: unknown,
		ctx: { waitUntil: (promise: Promise<unknown>) => void },
		isCron: boolean,
	) => Promise<{
		readonly launchTtlSeconds: boolean;
		readonly launchMachineType: boolean;
	}>;
	const waitUntil = vi.fn((_promise: Promise<unknown>) => undefined);
	const ask = async (isCron = false) =>
		(await sandboxCapabilities(service, { waitUntil }, isCron))
			.launchTtlSeconds;
	return {
		service,
		timeLimits,
		waitUntil,
		capabilities: async (from: unknown = service) =>
			await sandboxCapabilities(from, { waitUntil }, false),
		ask,
		/** Asks and lets time pass until there is an answer. */
		timed: async (isCron = false) => {
			const startedAt = Date.now();
			let done: { enforced: boolean; ms: number } | undefined;
			void ask(isCron).then((enforced) => {
				done = { enforced, ms: Date.now() - startedAt };
			});
			// Let an answer that needs no time arrive before time passes.
			for (let turn = 0; turn < 5 && !done; turn++) {
				await pass(0);
			}
			while (!done) {
				await pass(10);
			}
			return done;
		},
	};
}

describe("sandbox capabilities of a loaded worker", () => {
	it("asks the sandbox service with a time limit of 2 s", async () => {
		const copy = loadCopy(YES);
		expect(await copy.ask()).toBe(true);
		expect(copy.service.fetch).toHaveBeenCalledWith(
			"http://sandbox/v1/sandboxes/capabilities",
			{ signal: expect.any(AbortSignal) as AbortSignal },
		);
		expect(copy.timeLimits).toEqual([2000]);
		expect(SANDBOX_CAPABILITIES_TIMEOUT_MS).toBe(2000);
		expect(SANDBOX_CAPABILITIES_REPEAT_WAIT_MS).toBe(500);
		expect(SANDBOX_CAPABILITIES_PAUSE_MS).toBe(5000);
		expect(SANDBOX_CAPABILITIES_REFRESH_MS).toBe(60_000);
	});

	it.each<[string, Answer]>([
		["a timeout", HANGS],
		["a network error", REFUSED],
		["a 404", async () => new Response("", { status: 404 })],
		[
			"a 503",
			async () => Response.json({ launchTtlSeconds: true }, { status: 503 }),
		],
		["a non-JSON body", async () => new Response("ok")],
		["a JSON null", async () => Response.json(null)],
		[
			"a 2xx other than 200",
			async () => Response.json({ launchTtlSeconds: true }, { status: 203 }),
		],
		[
			"a truthy non-boolean",
			async () => Response.json({ launchTtlSeconds: 1 }),
		],
		["a real no", async () => Response.json({ launchTtlSeconds: false })],
	])(
		"%s is not kept: the next question after 5 s gets the yes",
		async (_name, answer) => {
			const copy = loadCopy(answer);
			expect(await copy.timed()).toMatchObject({ enforced: false });

			copy.service.answer = YES;
			await pass(5000);
			expect(await copy.ask()).toBe(true);
			expect(copy.service.fetch).toHaveBeenCalledTimes(2);
		},
	);

	it("within 5 s of a failed answer nobody asks again", async () => {
		const copy = loadCopy(HANGS);
		// The pause runs from the answer, not from the question.
		expect(await copy.timed()).toEqual({ enforced: false, ms: 2000 });

		copy.service.answer = YES;
		await pass(4999);
		expect(await Promise.all([copy.ask(), copy.ask()])).toEqual([false, false]);
		expect(copy.service.fetch).toHaveBeenCalledTimes(1);

		await pass(1);
		expect(await copy.ask()).toBe(true);
	});

	it("while the service hangs, a request waits 2 s for the first question of a copy and 500 ms for every later one", async () => {
		const copy = loadCopy(HANGS);
		expect(await copy.timed()).toEqual({ enforced: false, ms: 2000 });
		for (let question = 2; question <= 4; question++) {
			await pass(6500);
			expect(await copy.timed()).toEqual({ enforced: false, ms: 500 });
			expect(copy.service.fetch).toHaveBeenCalledTimes(question);
		}
	});

	it("while the service hangs, a cron run waits 2 s for every question", async () => {
		const copy = loadCopy(HANGS);
		expect(await copy.timed()).toEqual({ enforced: false, ms: 2000 });
		expect(await copy.timed(true)).toEqual({ enforced: false, ms: 2000 });
		expect(await copy.timed(true)).toEqual({ enforced: false, ms: 2000 });
		expect(copy.service.fetch).toHaveBeenCalledTimes(3);
	});

	it("a yes that arrives after 800 ms counts for the next request", async () => {
		const copy = loadCopy(REFUSED);
		expect(await copy.ask()).toBe(false);
		await pass(5000);

		copy.service.answer = after(800, YES);
		expect(await copy.timed()).toEqual({ enforced: false, ms: 500 });
		// The question outlives the request that asked it.
		expect(copy.waitUntil).toHaveBeenCalledTimes(2);
		await pass(300);
		expect(await copy.timed()).toEqual({ enforced: true, ms: 0 });
		expect(copy.service.fetch).toHaveBeenCalledTimes(2);
	});

	it("there is one question at a time, and later requests wait only for the rest of its 500 ms", async () => {
		const copy = loadCopy(HANGS);
		await copy.timed();
		await pass(5000);

		const first = copy.ask();
		await pass(300);
		expect(await copy.timed()).toEqual({ enforced: false, ms: 200 });
		expect(await first).toBe(false);
		// The question is still open, but no request waits for it any more.
		expect(await copy.timed()).toEqual({ enforced: false, ms: 0 });
		// A cron run waits for the same question until it is over.
		expect(await copy.timed(true)).toEqual({ enforced: false, ms: 1500 });
		expect(copy.service.fetch).toHaveBeenCalledTimes(2);
	});

	it("a refused start works on the next try after a hanging service is back", async () => {
		const copy = loadCopy(HANGS);
		await copy.timed();
		await pass(5000);
		expect(await copy.timed()).toEqual({ enforced: false, ms: 500 });

		copy.service.answer = YES;
		await pass(1500 + 5000);
		expect(await copy.ask()).toBe(true);
	});

	it("a question whose request was cut off does not block later ones", async () => {
		// The runtime can end a request together with its I/O: such a question
		// is never answered, not even by its time limit.
		const copy = loadCopy(async () => await new Promise(() => undefined));
		expect(await copy.timed()).toEqual({ enforced: false, ms: 2000 });

		copy.service.answer = YES;
		await pass(4999);
		expect(await copy.ask()).toBe(false);
		await pass(1);
		expect(await copy.ask()).toBe(true);
	});

	it("never leaves a rejected promise behind", async () => {
		const copy = loadCopy(REFUSED);
		await copy.ask();
		copy.service.answer = HANGS;
		await pass(5000);
		await copy.timed();
		await pass(2000);
		expect(copy.waitUntil).toHaveBeenCalledTimes(2);
		for (const [promise] of copy.waitUntil.mock.calls) {
			await expect(promise).resolves.toBeUndefined();
		}
	});

	it("a cron pass asks again also within 5 s of a failed answer", async () => {
		const copy = loadCopy(REFUSED);
		expect(await copy.ask()).toBe(false);
		expect(await copy.ask(true)).toBe(false);
		expect(copy.service.fetch).toHaveBeenCalledTimes(2);

		copy.service.answer = YES;
		expect(await copy.ask(true)).toBe(true);
		expect(await copy.ask()).toBe(true);
		expect(copy.service.fetch).toHaveBeenCalledTimes(3);
	});

	it("requests that arrive together in a new copy all get the yes", async () => {
		const copy = loadCopy(after(1900, YES));
		const together = [copy.timed(), copy.timed(), copy.timed(true)];
		await pass(1000);
		expect(await copy.timed()).toEqual({ enforced: true, ms: 900 });
		expect(await Promise.all(together)).toEqual(
			together.map(() => ({ enforced: true, ms: 1900 })),
		);
		expect(copy.service.fetch).toHaveBeenCalledTimes(1);
	});

	it("a yes to the TTL is kept whatever later answers say, and nothing waits any more", async () => {
		const copy = loadCopy(YES);
		expect(await copy.ask()).toBe(true);
		for (const answer of [
			REFUSED,
			HANGS,
			async () => Response.json({ launchTtlSeconds: false }),
			async () => new Response("", { status: 503 }),
		]) {
			copy.service.answer = answer;
			await pass(24 * 60 * 60 * 1000);
			expect(await copy.timed()).toEqual({ enforced: true, ms: 0 });
			expect(await copy.timed(true)).toEqual({ enforced: true, ms: 0 });
		}
	});

	it("a worker learns the size without a reload once the service knows it, and no request waits", async () => {
		const copy = loadCopy(OLD_SERVICE);
		const handedOut = await copy.capabilities();
		expect(handedOut.launchTtlSeconds).toBe(true);
		expect(handedOut.launchMachineType).toBe(false);

		// The new service answers slowly: still nobody waits for it.
		copy.service.answer = after(1500, YES);
		await pass(4999);
		expect(await copy.timed()).toEqual({ enforced: true, ms: 0 });
		expect(copy.service.fetch).toHaveBeenCalledTimes(1);
		await pass(1);
		expect(await copy.timed()).toEqual({ enforced: true, ms: 0 });
		expect(await copy.timed(true)).toEqual({ enforced: true, ms: 0 });
		expect(copy.service.fetch).toHaveBeenCalledTimes(2);
		expect(copy.waitUntil).toHaveBeenCalledTimes(2);
		expect(handedOut.launchMachineType).toBe(false);
		await pass(1500);
		expect(handedOut.launchMachineType).toBe(true);
	});

	it("a change of the organization's permission arrives within a minute, in both directions", async () => {
		const copy = loadCopy(NO_SIZES);
		const handedOut = await copy.capabilities();
		expect(handedOut.launchMachineType).toBe(false);
		for (const [answer, expected] of [
			[YES, true],
			[NO_SIZES, false],
			[YES, true],
		] as const) {
			copy.service.answer = answer;
			const asked = copy.service.fetch.mock.calls.length;
			await pass(59_999);
			expect(await copy.timed()).toEqual({ enforced: true, ms: 0 });
			expect(await copy.timed(true)).toEqual({ enforced: true, ms: 0 });
			expect(copy.service.fetch).toHaveBeenCalledTimes(asked);
			expect(handedOut.launchMachineType).toBe(!expected);
			await pass(1);
			await copy.ask();
			await pass(0);
			expect(copy.service.fetch).toHaveBeenCalledTimes(asked + 1);
			expect(handedOut.launchMachineType).toBe(expected);
		}
	});

	it("a question without an answer keeps what is known about the size, and is repeated after 5 s", async () => {
		for (const answer of [
			REFUSED,
			async () => new Response("", { status: 503 }),
		]) {
			const copy = loadCopy(YES);
			const handedOut = await copy.capabilities();
			copy.service.answer = answer;
			await pass(60_000);
			await copy.ask();
			await pass(0);
			expect(handedOut.launchMachineType).toBe(true);
			copy.service.answer = NO_SIZES;
			await pass(5000);
			await copy.ask();
			await pass(0);
			expect(handedOut.launchMachineType).toBe(false);
			expect(copy.service.fetch).toHaveBeenCalledTimes(3);
		}
	});

	it.each([1, "true", null, {}])(
		"only a boolean yes counts for the size, not %j",
		async (launchMachineType) => {
			const copy = loadCopy(async () =>
				Response.json({ launchTtlSeconds: true, launchMachineType }),
			);
			const { launchMachineType: size, launchTtlSeconds } =
				await copy.capabilities();
			expect({ size, launchTtlSeconds }).toEqual({
				size: false,
				launchTtlSeconds: true,
			});
		},
	);

	it("capabilities handed out before the yes report it afterwards", async () => {
		const copy = loadCopy(REFUSED);
		const early = await copy.capabilities();
		expect(early.launchTtlSeconds).toBe(false);
		copy.service.answer = YES;
		await pass(5000);
		await copy.ask();
		expect(early.launchTtlSeconds).toBe(true);
	});

	it("a missing service is not known to enforce and does not throw", async () => {
		const copy = loadCopy(YES);
		expect((await copy.capabilities(null)).launchTtlSeconds).toBe(false);
	});
});
