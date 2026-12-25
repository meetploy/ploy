import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
	SANDBOX_CAPABILITIES_PAUSE_MS,
	SANDBOX_CAPABILITIES_RUNTIME_CODE,
	SANDBOX_CAPABILITIES_TIMEOUT_MS,
} from "./sandbox-capabilities-runtime-code.js";

type Answer = (signal: AbortSignal) => Promise<Response>;

const YES: Answer = async () => Response.json({ launchTtlSeconds: true });
const REFUSED: Answer = async () => {
	throw new Error("connect ECONNREFUSED");
};
const HANGS: Answer = async (signal) =>
	await new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason as Error));
	});

/** Evaluates the module once, as one loaded copy of a worker does. */
function loadCopy(answer: Answer) {
	const clock = { now: 1_000_000 };
	const service = {
		answer,
		fetch: vi.fn(
			async (_url: string, init: { signal: AbortSignal }) =>
				await service.answer(init.signal),
		),
	};
	const timeouts: { ms: number; expire: () => void }[] = [];
	const sandboxCapabilities = runInNewContext(
		`${SANDBOX_CAPABILITIES_RUNTIME_CODE.replaceAll(/^export /gm, "")}\nsandboxCapabilities;`,
		{
			Date: { now: () => clock.now },
			AbortSignal: {
				timeout: (ms: number) => {
					const controller = new AbortController();
					timeouts.push({
						ms,
						expire: () => {
							clock.now += ms;
							controller.abort(new DOMException("timed out", "TimeoutError"));
						},
					});
					return controller.signal;
				},
			},
		},
	) as (
		service: unknown,
		isCron: boolean,
	) => Promise<{ readonly launchTtlSeconds: boolean }>;
	return {
		clock,
		service,
		timeouts,
		capabilities: sandboxCapabilities,
		ask: async (isCron = false) =>
			(await sandboxCapabilities(service, isCron)).launchTtlSeconds,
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
		expect(copy.timeouts.map(({ ms }) => ms)).toEqual([2000]);
		expect(SANDBOX_CAPABILITIES_TIMEOUT_MS).toBe(2000);
		expect(SANDBOX_CAPABILITIES_PAUSE_MS).toBe(5000);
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
			const failed = copy.ask();
			if (answer === HANGS) {
				copy.timeouts[0].expire();
			}
			expect(await failed).toBe(false);

			copy.service.answer = YES;
			copy.clock.now += 5000;
			expect(await copy.ask()).toBe(true);
			expect(copy.service.fetch).toHaveBeenCalledTimes(2);
		},
	);

	it("within 5 s of a failed answer nobody asks again", async () => {
		const copy = loadCopy(HANGS);
		const failed = copy.ask();
		// The pause runs from the answer, not from the question.
		copy.timeouts[0].expire();
		expect(await failed).toBe(false);

		copy.service.answer = YES;
		copy.clock.now += 4999;
		expect(await Promise.all([copy.ask(), copy.ask()])).toEqual([false, false]);
		expect(copy.service.fetch).toHaveBeenCalledTimes(1);

		copy.clock.now += 1;
		expect(await copy.ask()).toBe(true);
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
		const copy = loadCopy(YES);
		expect(await Promise.all([copy.ask(), copy.ask(), copy.ask(true)])).toEqual(
			[true, true, true],
		);
	});

	it("a yes is kept and not asked again", async () => {
		const copy = loadCopy(YES);
		expect(await copy.ask()).toBe(true);
		copy.service.answer = REFUSED;
		copy.clock.now += 24 * 60 * 60 * 1000;
		expect(await copy.ask()).toBe(true);
		expect(await copy.ask(true)).toBe(true);
		expect(copy.service.fetch).toHaveBeenCalledTimes(1);
	});

	it("a question that fails after another got the yes does not undo it", async () => {
		const copy = loadCopy(HANGS);
		const slow = copy.ask();
		copy.service.answer = YES;
		expect(await copy.ask()).toBe(true);
		copy.timeouts[0].expire();
		expect(await slow).toBe(true);
		expect(await copy.ask()).toBe(true);
		expect(copy.service.fetch).toHaveBeenCalledTimes(2);
	});

	it("capabilities handed out before the yes report it afterwards", async () => {
		const copy = loadCopy(REFUSED);
		const early = await copy.capabilities(copy.service, false);
		expect(early.launchTtlSeconds).toBe(false);
		copy.service.answer = YES;
		copy.clock.now += 5000;
		await copy.ask();
		expect(early.launchTtlSeconds).toBe(true);
	});

	it("a missing service is not known to enforce and does not throw", async () => {
		const copy = loadCopy(YES);
		expect((await copy.capabilities(undefined, false)).launchTtlSeconds).toBe(
			false,
		);
	});
});
