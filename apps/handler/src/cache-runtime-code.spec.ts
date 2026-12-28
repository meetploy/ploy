import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { PloyPreflightService } from "./serve.js";

import type { AddressInfo } from "node:net";

/**
 * The runtime modules the handler loads next to a worker, run as shipped
 * against a real HTTP service that answers, refuses, stalls or recovers.
 */

const PAUSE_MS = 3000;
const PROJECT = { projectId: "project", deploymentId: "deployment" };

interface CacheBinding {
	get: (key: string) => Promise<string | null>;
	set: (
		key: string,
		value: string,
		options?: { ttl?: number },
	) => Promise<void>;
}

interface Service {
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

type Initialize<Binding> = (
	service: Service,
	endpoint: string,
	...rest: unknown[]
) => Binding;

let modules: Record<string, { js: string }> = {};

/** The modules of a deployment that has every binding a broker serves. */
async function loadRuntimeModules(): Promise<typeof modules> {
	let load: () => Promise<unknown> = async () => undefined;
	const env = {
		loader: {
			get: (_id: string | null, factory: () => Promise<unknown>) => {
				load = factory;
				return {
					getEntrypoint: () => ({
						fetch: async () => new Response(null, { status: 204 }),
					}),
				};
			},
		},
		internal: {
			fetch: async () =>
				Response.json({
					...PROJECT,
					projectKind: "dynamic",
					organizationId: "org",
					queueBindings: [
						{ bindingName: "QUEUE", queueId: "q", queueName: "q" },
					],
					cacheBindings: [
						{ bindingName: "CACHE", cacheId: "c", cacheName: "c" },
					],
					stateBindings: [
						{ bindingName: "STATE", stateId: "s", stateName: "s" },
					],
					fsBindings: [{ bindingName: "FILES", fsId: "f", fsName: "f" }],
					workflowBindings: [
						{ bindingName: "FLOW", workflowId: "w", workflowName: "w" },
					],
					timerBindings: [
						{ bindingName: "TIMER", timerId: "t", timerName: "t" },
					],
				}),
		},
		s3: {
			fetch: async (url: string | Request) => {
				const path = String(url);
				if (path.endsWith("/ploy-manifest.json")) {
					return Response.json({ version: 1, mainModule: "index.js" });
				}
				return path.endsWith("/index.js")
					? new Response("export default {};")
					: new Response("<Error><Code>NoSuchKey</Code></Error>", {
							status: 404,
						});
			},
		},
		memoryCache: { read: vi.fn() },
		S3_BUCKET: "ploy",
		S3_ENDPOINT: "http://s3.local",
		S3_REGION: "us-east-1",
		S3_ACCESS_KEY_ID: "key",
		S3_SECRET_ACCESS_KEY: "secret",
	} as never;
	const response = await PloyPreflightService.fetch(
		new Request("http://handler-preflight/preflight", {
			method: "POST",
			body: JSON.stringify(PROJECT),
		}),
		env,
		{ exports: { PloyScopedService: vi.fn(() => ({})) } } as never,
	);
	expect(response.status).toBe(200);
	const config = (await load()) as { modules: typeof modules };
	return config.modules;
}

/** Added to the clock the runtime reads, to pass a pause without waiting. */
let clockOffsetMs = 0;
const runtimePerformance = {
	timeOrigin: performance.timeOrigin,
	now: () => performance.now() + clockOffsetMs,
};
let dateReads = 0;
class RuntimeDate extends Date {
	public static override now(): number {
		dateReads++;
		return Date.now() + clockOffsetMs;
	}
}
/** Those of the instances that the current test started. */
let activeTimers = new Set<NodeJS.Timeout>();
/** The runtime refuses more timers of one request; a fired one still counts. */
const MAX_TIMERS = 10_000;
/** Those that the worker itself keeps open. */
let heldTimers = 0;
class TimerRefusedError extends Error {}

/** Evaluates a runtime module once, as one worker instance does. */
function startInstance<Binding>(name: string, initializer: string) {
	const source = (module: string): string =>
		modules[`__ploy_runtime/${module}`].js
			.replaceAll(
				/^import .* from "(?:\.\/|node:)(.*)";$/gm,
				(_line, imported: string) =>
					imported === "broker-retry.js" ? source(imported) : "",
			)
			.replaceAll(/^export /gm, "");
	const timers = activeTimers;
	return runInNewContext(`${source(name)}\n${initializer}`, {
		AbortController,
		AbortSignal,
		AsyncLocalStorage,
		DOMException,
		Error,
		Headers,
		Response,
		TextDecoder,
		TextEncoder,
		Uint8Array,
		Date: RuntimeDate,
		performance: runtimePerformance,
		setTimeout: (callback: () => void, delayMs: number) => {
			if (heldTimers + timers.size >= MAX_TIMERS) {
				throw new TimerRefusedError("too many timers");
			}
			const timer = setTimeout(() => {
				try {
					callback();
				} catch (error) {
					// It ends only the callback, as in the runtime.
					if (!(error instanceof TimerRefusedError)) {
						throw error;
					}
				} finally {
					timers.delete(timer);
				}
			}, delayMs);
			timers.add(timer);
			return timer;
		},
		clearTimeout: (timer: NodeJS.Timeout) => {
			timers.delete(timer);
			clearTimeout(timer);
		},
	}) as Initialize<Binding>;
}

type Answer = (
	response: ServerResponse,
	body: { key?: string; value?: string },
) => void;

const HANG: Answer = () => undefined;
const VALUE: Answer = (response) => {
	response.end(JSON.stringify({ success: true, value: "stored" }));
};
const after =
	(delayMs: number, answer: Answer): Answer =>
	(response, body) => {
		setTimeout(() => answer(response, body), delayMs);
	};

let answer: Answer = VALUE;
let received: string[] = [];
let port = 0;
let server: Server;

async function listen(onPort = 0) {
	server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => (body += chunk));
		request.on("end", () => {
			received.push(request.url!);
			response.setHeader("Content-Type", "application/json");
			answer(response, body ? (JSON.parse(body) as { key?: string }) : {});
		});
	});
	server.listen(onPort, "127.0.0.1");
	await once(server, "listening");
	port = (server.address() as AddressInfo).port;
}

async function close() {
	if (!server.listening) {
		return;
	}
	server.closeAllConnections();
	server.close();
	await once(server, "close");
}

/** The runtime marks an error of a call that got no answer as retryable. */
const serviceOn = (getPort: () => number): Service => ({
	fetch: (url, init) =>
		fetch(
			url.replace("http://broker", `http://127.0.0.1:${getPort()}`),
			init,
		).catch((error: Error) => {
			throw Object.assign(error, { retryable: true });
		}),
});
const service = serviceOn(() => port);

/**
 * A service in a thread of its own, which goes on while the worker computes.
 * It is ready to answer: the connection of a first call is already open.
 */
async function startServiceThread(delayMs: number) {
	const thread = new Worker(
		`const { createServer } = require("node:http");
		const { parentPort } = require("node:worker_threads");
		const server = createServer((request, response) => {
			request.resume().on("end", () => setTimeout(() => {
				response.end('{"success":true,"value":"stored"}');
			}, ${delayMs}));
		});
		server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));`,
		{ eval: true },
	);
	const [threadPort] = (await once(thread, "message")) as [number];
	const threadService = serviceOn(() => threadPort);
	await (await threadService.fetch("http://broker/")).text();
	return { service: threadService, stop: () => thread.terminate() };
}

function startCache(from: Service = service): CacheBinding {
	return startInstance<CacheBinding>("cache-runtime.js", "initializeCache")(
		from,
		"http://broker/cache/",
	);
}

type RunAsDelivery = <T>(handler: () => T) => T;

/** The cache of one instance, and what the wrapper runs its deliveries in. */
function startWorker(from: Service = service) {
	const { initializeCache, runAsDelivery } = startInstance<never>(
		"cache-runtime.js",
		"({ initializeCache, runAsDelivery })",
	) as unknown as {
		initializeCache: Initialize<CacheBinding>;
		runAsDelivery: RunAsDelivery;
	};
	return {
		cache: initializeCache(from, "http://broker/cache/"),
		runAsDelivery,
	};
}

/** Both ways a worker is called. */
const KINDS: { kind: string; as: (run: RunAsDelivery) => RunAsDelivery }[] = [
	{ kind: "request", as: () => (handler) => handler() },
	{ kind: "delivery", as: (runAsDelivery) => runAsDelivery },
];

/** Keeps the thread busy, as when a page is rendered. */
function block(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * A gap between two block() calls. It starts in a turn of its own, because a
 * timer set right after a block counts the block as well. It ends in one where
 * Node looks at timers before it reads answers, the order that loses calls.
 */
async function pauseAfterBlock(ms: number): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setTimeout(resolve, ms));
	await new Promise((resolve) => setImmediate(resolve));
}

async function timed<T>(run: () => Promise<T>) {
	const startedAt = performance.now();
	const result = await run();
	return { result, ms: performance.now() - startedAt };
}

const outcome = (call: Promise<unknown>) =>
	call.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);

const unavailable = {
	error: expect.objectContaining({
		name: "PloyServiceUnavailableError",
		status: 503,
		serviceName: "broker",
		message: expect.stringMatching(
			/^broker service is temporarily unavailable: /,
		),
	}),
};

beforeAll(async () => {
	modules = await loadRuntimeModules();
});

beforeEach(async () => {
	answer = VALUE;
	received = [];
	clockOffsetMs = 0;
	dateReads = 0;
	activeTimers = new Set();
	heldTimers = 0;
	await listen();
});

afterEach(close);
afterAll(close);

describe("cache calls", () => {
	it("read and write values", async () => {
		const cache = startCache();
		const bodies: unknown[] = [];
		answer = (response, body) => {
			bodies.push(body);
			response.end(JSON.stringify({ success: true, value: null }));
		};

		expect(await cache.get("a")).toBeNull();
		expect(await cache.set("a", "1", { ttl: 60 })).toBeUndefined();
		expect(await cache.set("a", "2")).toBeUndefined();

		expect(received).toEqual(["/cache/get", "/cache/set", "/cache/set"]);
		expect(bodies).toEqual([
			{ key: "a" },
			{ key: "a", value: "1", ttl: 60 },
			{ key: "a", value: "2", ttl: null },
		]);
		expect(activeTimers.size).toBe(0);
	});

	it("never read the date, which would end a Next.js prerender", async () => {
		const cache = startCache();
		await cache.set("a", "1");
		await cache.get("a");
		await close();
		await outcome(cache.get("a"));

		expect(dateReads).toBe(0);
	});

	it("reject together after one time limit when the service hangs", async () => {
		answer = HANG;
		const cache = startCache();

		const { result, ms } = await timed(async () => {
			const results = [];
			for (const key of ["a", "b", "c"]) {
				results.push(await outcome(cache.get(key)));
				results.push(await outcome(cache.set(key, "value")));
			}
			return results;
		});

		expect(result).toEqual(Array.from({ length: 6 }, () => unavailable));
		expect(ms).toBeGreaterThan(900);
		expect(ms).toBeLessThan(1600);
		expect(received).toHaveLength(1);
		expect(activeTimers.size).toBe(0);
	});

	it("reject at once when the service refuses, and work again after it is back", async () => {
		const cache = startCache();
		await close();

		const refused = await timed(() => outcome(cache.get("a")));
		expect(refused.result).toEqual(unavailable);
		expect(refused.ms).toBeLessThan(500);

		await listen(port);
		expect(await cache.get("a")).toBe("stored");
	});

	it("let one call try again after the pause, and renew it when that fails", async () => {
		answer = HANG;
		const cache = startCache();
		await outcome(cache.get("a"));
		expect(received).toHaveLength(1);

		clockOffsetMs += PAUSE_MS;
		const calls = () =>
			Promise.all([1, 2, 3, 4, 5].map((key) => outcome(cache.get(`${key}`))));
		expect(await calls()).toEqual(Array.from({ length: 5 }, () => unavailable));
		expect(received).toHaveLength(2);

		clockOffsetMs += PAUSE_MS - 100;
		expect((await timed(calls)).ms).toBeLessThan(100);
		expect(received).toHaveLength(2);

		clockOffsetMs += 200;
		answer = VALUE;
		const [first, ...others] = await calls();
		expect(first).toEqual({ value: "stored" });
		expect(others).toEqual(Array.from({ length: 4 }, () => unavailable));
		expect(await calls()).toEqual(
			Array.from({ length: 5 }, () => ({ value: "stored" })),
		);
	});

	it("try again even when the call that tried never finished", async () => {
		answer = HANG;
		let answers = service.fetch;
		const cache = startCache({ fetch: (...args) => answers(...args) });
		await outcome(cache.get("a"));
		answer = VALUE;

		clockOffsetMs += PAUSE_MS;
		// The runtime drops the calls of a request that was cancelled.
		answers = () => new Promise(() => undefined);
		void cache.get("a");
		answers = service.fetch;
		expect(await outcome(cache.get("a"))).toEqual(unavailable);

		clockOffsetMs += PAUSE_MS;
		expect(await cache.get("a")).toBe("stored");
		await vi.waitFor(() => expect(activeTimers.size).toBe(0), 2000);
	});

	it("share the pause between bindings of an instance, not between instances", async () => {
		const initialize = startInstance<CacheBinding>(
			"cache-runtime.js",
			"initializeCache",
		);
		answer = HANG;
		await outcome(initialize(service, "http://broker/one/").get("a"));
		answer = VALUE;

		const second = initialize(service, "http://broker/two/");
		expect(await outcome(second.get("a"))).toEqual(unavailable);
		expect(await startCache().get("a")).toBe("stored");
	});

	it("wait for a slow answer, also many at the same time", async () => {
		answer = after(600, VALUE);
		const cache = startCache();

		const values = await Promise.all(
			Array.from({ length: 100 }, (_, key) => cache.get(`${key}`)),
		);

		expect(values).toEqual(Array.from({ length: 100 }, () => "stored"));
		expect(activeTimers.size).toBe(0);
	});

	it("wait for their turn while the service works through earlier calls", async () => {
		// One answer at a time, in pairs whose order is swapped.
		const waiting: (() => void)[] = [];
		answer = (response, body) => {
			waiting.push(() => VALUE(response, body));
			if (waiting.length % 2 === 0) {
				const [first, second] = waiting.slice(-2);
				const turn = waiting.length * 20;
				setTimeout(second, turn - 20);
				setTimeout(first, turn);
			}
		};
		const cache = startCache();

		const { result, ms } = await timed(() =>
			Promise.all(
				Array.from({ length: 100 }, (_, key) => outcome(cache.get(`${key}`))),
			),
		);

		expect(result).toEqual(
			Array.from({ length: 100 }, () => ({ value: "stored" })),
		);
		expect(ms).toBeGreaterThan(1900);
		expect(activeTimers.size).toBe(0);
	});

	it("wait for their turn although later calls are answered in between", async () => {
		// The first burst is answered up to 1950 ms. A second one starts at
		// 600 ms, and each of its answers comes right after one to the first.
		answer = (response, body) => {
			const [burst, index] = body.key!.split(":").map(Number);
			const at = 50 + index * 100 - (burst === 0 ? 0 : 590);
			setTimeout(() => VALUE(response, body), at);
		};
		const cache = startCache();
		const calls = (burst: number, indexes: number[]) =>
			indexes.map((index) => outcome(cache.get(`${burst}:${index}`)));

		const first = calls(
			0,
			Array.from({ length: 20 }, (_, index) => index),
		);
		await new Promise((resolve) => setTimeout(resolve, 600));
		const second = calls(
			1,
			Array.from({ length: 13 }, (_, index) => index + 7),
		);

		expect(await Promise.all([...first, ...second])).toEqual(
			Array.from({ length: 33 }, () => ({ value: "stored" })),
		);
		expect(activeTimers.size).toBe(0);
	});

	it("finish reading an answer that begins late in a burst", async () => {
		// Twenty short answers up to 1200 ms, then twenty that begin at 1650 ms
		// and take 200 ms to read.
		answer = (response, body) => {
			const key = Number(body.key);
			if (key < 20) {
				setTimeout(() => VALUE(response, body), 250 + key * 50);
				return;
			}
			setTimeout(() => {
				response.write('{"success":true,');
				setTimeout(() => response.end('"value":"stored"}'), 200);
			}, 1650);
		};
		const cache = startCache();

		const results = await Promise.all(
			Array.from({ length: 40 }, (_, key) => outcome(cache.get(`${key}`))),
		);

		expect(results).toEqual(
			Array.from({ length: 40 }, () => ({ value: "stored" })),
		);
	});

	it("give up on a stuck call although later calls are answered", async () => {
		answer = (response, body) =>
			body.key === "stuck" ? undefined : VALUE(response, body);
		const cache = startCache();

		let done = false;
		const stuck = timed(() => outcome(cache.get("stuck"))).finally(
			() => (done = true),
		);
		while (!done) {
			expect(await cache.get("a")).toBe("stored");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}

		// The last answer to its burst comes after up to 500 ms, and the call
		// waits on for up to 1500 ms from there.
		expect((await stuck).result).toEqual(unavailable);
		expect((await stuck).ms).toBeLessThan(2500);
	});

	it("keep using the cache when one slow call fails next to answered ones", async () => {
		answer = (response, body) =>
			body.key === "slow" ? undefined : VALUE(response, body);
		const cache = startCache();

		const slow = outcome(cache.get("slow"));
		expect(await cache.get("a")).toBe("stored");
		expect(await slow).toEqual(unavailable);

		expect(await cache.get("b")).toBe("stored");
	});

	it.each(KINDS)(
		"are sent once more after a lost connection (as a $kind)",
		async ({ as }) => {
			let calls = 0;
			answer = (response, body) =>
				++calls % 2 === 1 ? response.destroy() : VALUE(response, body);
			const { cache, runAsDelivery } = startWorker();
			const run = as(runAsDelivery);

			expect(await run(() => cache.get("a"))).toBe("stored");
			await run(() => cache.set("a", "1"));

			expect(received).toEqual([
				"/cache/get",
				"/cache/get",
				"/cache/set",
				"/cache/set",
			]);
			expect(activeTimers.size).toBe(0);
		},
	);

	it("are not sent again after an answer began", async () => {
		answer = (response) => {
			response.setHeader("Content-Length", 100);
			response.write('{"success":true,');
			setTimeout(() => response.destroy(), 20);
		};
		const cache = startCache();
		expect(await outcome(cache.get("a"))).toEqual(unavailable);
		expect(received).toHaveLength(1);

		answer = VALUE;
		expect(await cache.get("a")).toBe("stored");
	});

	it("are not sent again after an error that is no lost connection", async () => {
		const failing = vi.fn(() => Promise.reject(new Error("failed")));
		expect(await outcome(startCache({ fetch: failing }).get("a"))).toEqual(
			unavailable,
		);
		expect(failing).toHaveBeenCalledTimes(1);
	});

	it("wait no longer than one time limit for both sends together", async () => {
		answer = (response) => {
			if (received.length === 1) {
				setTimeout(() => response.destroy(), 700);
			}
		};
		const cache = startCache();

		const { result, ms } = await timed(() => outcome(cache.get("a")));

		expect(result).toEqual(unavailable);
		expect(received).toHaveLength(2);
		expect(ms).toBeGreaterThan(900);
		expect(ms).toBeLessThan(1300);

		// The limit was reached, so this does start the pause.
		expect((await timed(() => outcome(cache.get("a")))).ms).toBeLessThan(100);
		expect(received).toHaveLength(2);
		expect(activeTimers.size).toBe(0);
	});

	it.each([MAX_TIMERS, 2])(
		"have time for the second send when the worker computed meanwhile (%i timers left)",
		async (timersLeft) => {
			heldTimers = MAX_TIMERS - timersLeft;
			answer = (response, body) => {
				if (received.length === 1) {
					setTimeout(() => response.destroy(), 200);
				} else {
					after(500, VALUE)(response, body);
				}
			};
			const call = startCache().get("a");
			await vi.waitFor(() => expect(received).toHaveLength(1), { interval: 5 });
			// By then the measuring timer has fired and was set again.
			await new Promise((resolve) => setTimeout(resolve, 100));
			block(1500);

			expect(await call).toBe("stored");
		},
	);

	it("start no pause when connections fail, and are then sent only once", async () => {
		const flaky = vi.fn(service.fetch);
		const cache = startCache({ fetch: flaky });
		await close();

		expect(await outcome(cache.get("a"))).toEqual(unavailable);
		expect(flaky).toHaveBeenCalledTimes(2);
		const { ms } = await timed(async () => {
			for (let call = 0; call < 20; call++) {
				expect(await outcome(cache.get("a"))).toEqual(unavailable);
			}
		});
		expect(flaky).toHaveBeenCalledTimes(22);
		expect(ms).toBeLessThan(400);

		await listen(port);
		expect(await cache.get("a")).toBe("stored");
		await close();
		expect(await outcome(cache.get("a"))).toEqual(unavailable);
		expect(flaky).toHaveBeenCalledTimes(25);
	});

	it("do not renew the pause when the call that tries again is refused", async () => {
		answer = HANG;
		const cache = startCache();
		await outcome(cache.get("a"));
		await close();
		clockOffsetMs += PAUSE_MS;
		expect(await outcome(cache.get("a"))).toEqual(unavailable);

		answer = VALUE;
		await listen(port);
		expect(await cache.get("a")).toBe("stored");
	});

	it("pause after one time limit when the service hangs right after an answer", async () => {
		const cache = startCache();
		expect(await cache.get("a")).toBe("stored");

		answer = HANG;
		const { ms } = await timed(async () => {
			expect(await outcome(cache.get("b"))).toEqual(unavailable);
			expect(await outcome(cache.get("c"))).toEqual(unavailable);
		});

		expect(ms).toBeLessThan(1600);
		expect(received).toHaveLength(2);
	});

	it("give large values the time to be sent", async () => {
		const large = "x".repeat(8 * 1024 * 1024);
		const cache = startCache();

		answer = after(1500, VALUE);
		await cache.set("large", large);

		answer = (response) => {
			const text = JSON.stringify({ success: true, value: large });
			response.setHeader("Content-Length", text.length);
			response.write(text.slice(0, 100));
			setTimeout(() => response.end(text.slice(100)), 1500);
		};
		expect(await cache.get("large")).toBe(large);
		expect(activeTimers.size).toBe(0);
	});

	it("give up on an answer that stops half way", async () => {
		answer = (response) => {
			response.setHeader("Content-Length", 100);
			response.write('{"success":true,');
		};
		const cache = startCache();

		const { result, ms } = await timed(() => outcome(cache.get("a")));

		expect(result).toEqual(unavailable);
		expect(ms).toBeLessThan(1600);
	});

	it("read an answer that arrived while the worker was computing", async () => {
		answer = (response, body) => {
			VALUE(response, body);
			block(1300);
		};

		expect(await startCache().get("a")).toBe("stored");
	});

	it.each(
		KINDS.flatMap((kind) => [60, 300].map((delayMs) => ({ ...kind, delayMs }))),
	)(
		"have their whole time when the worker computes before the call leaves (as a $kind, answer after $delayMs ms)",
		async ({ as, delayMs }) => {
			answer = after(delayMs, VALUE);
			const { cache, runAsDelivery } = startWorker();
			const run = as(runAsDelivery);

			const early = run(() => outcome(cache.get("a")));
			block(1300);
			expect(received).toHaveLength(0);

			expect(await early).toEqual({ value: "stored" });
			expect(await run(() => cache.get("b"))).toBe("stored");
			expect(activeTimers.size).toBe(0);
		},
	);

	it.each(KINDS)(
		"lose nothing while the worker computes between them (as a $kind)",
		async ({ as }) => {
			// The calls leave in a pause of 30 ms, and their answers arrive while
			// the worker computes again.
			const { service: busyService, stop } = await startServiceThread(100);
			const { cache, runAsDelivery } = startWorker(busyService);

			const results = await as(runAsDelivery)(async () => {
				const calls = [];
				for (let round = 0; round < 3; round++) {
					calls.push(outcome(cache.get("a")), outcome(cache.set("a", "1")));
					block(1200);
					await pauseAfterBlock(30);
				}
				return await Promise.all(calls);
			});
			await stop();

			expect(results.filter((result) => "error" in result)).toEqual([]);
			expect(activeTimers.size).toBe(0);
		},
	);

	it("still end after one time limit when the worker computes first", async () => {
		answer = HANG;
		const early = outcome(startCache().get("a"));
		block(1300);

		const { result, ms } = await timed(() => early);

		expect(result).toEqual(unavailable);
		expect(ms).toBeGreaterThan(900);
		expect(ms).toBeLessThan(1600);
	});

	it("still end when the worker holds nearly all timers it may have", async () => {
		answer = HANG;
		heldTimers = MAX_TIMERS - 10;
		const cache = startCache();

		const { result, ms } = await timed(() =>
			Promise.all(Array.from({ length: 8 }, () => outcome(cache.get("a")))),
		);

		expect(result).toEqual(Array.from({ length: 8 }, () => unavailable));
		expect(ms).toBeLessThan(1600);
		expect(activeTimers.size).toBe(0);
	}, 5000);

	it.each(KINDS)(
		"still end when calls and the worker's timers reach the limit (as a $kind)",
		async ({ kind, as }) => {
			answer = HANG;
			heldTimers = MAX_TIMERS - 8;
			const { cache, runAsDelivery } = startWorker();

			const { result, ms } = await timed(() =>
				as(runAsDelivery)(() =>
					Promise.all(Array.from({ length: 8 }, () => outcome(cache.get("a")))),
				),
			);

			expect(result).toEqual(Array.from({ length: 8 }, () => unavailable));
			expect(ms).toBeLessThan(kind === "request" ? 1600 : 11_500);
			expect(activeTimers.size).toBe(0);
		},
		15_000,
	);

	it.each(KINDS)(
		"are all answered when no timer is left to measure with (as a $kind)",
		async ({ as }) => {
			heldTimers = MAX_TIMERS - 8;
			// The answers are there before the first timer of any call fires.
			const { cache, runAsDelivery } = startWorker({
				fetch: async () => Response.json({ success: true, value: "stored" }),
			});

			const results = await as(runAsDelivery)(() =>
				Promise.all(Array.from({ length: 8 }, () => outcome(cache.get("a")))),
			);

			expect(results).toEqual(
				Array.from({ length: 8 }, () => ({ value: "stored" })),
			);
			expect(activeTimers.size).toBe(0);
		},
	);

	it.each([
		{ ...KINDS[0], lostAfterMs: 700, limitMs: 1000 },
		{ ...KINDS[1], lostAfterMs: 7000, limitMs: 10_000 },
	])(
		"share one time limit between both sends when no timer is left to measure with (as a $kind)",
		async ({ as, lostAfterMs, limitMs }) => {
			answer = (response) => {
				if (received.length === 1) {
					setTimeout(() => response.destroy(), lostAfterMs);
				}
			};
			heldTimers = MAX_TIMERS - 1;
			const { cache, runAsDelivery } = startWorker();

			const { result, ms } = await timed(() =>
				as(runAsDelivery)(() => outcome(cache.get("a"))),
			);

			expect(result).toEqual(unavailable);
			expect(received).toHaveLength(2);
			expect(ms).toBeGreaterThan(limitMs * 0.9);
			expect(ms).toBeLessThan(limitMs * 1.3);
			expect(activeTimers.size).toBe(0);
		},
		25_000,
	);

	it.each(KINDS)(
		"are not sent without a time limit, and say why (as a $kind)",
		async ({ as }) => {
			heldTimers = MAX_TIMERS;
			const { cache, runAsDelivery } = startWorker();

			const result = await as(runAsDelivery)(() => outcome(cache.get("a")));

			expect(result).toEqual(unavailable);
			expect(result).toHaveProperty(
				"error.cause",
				expect.any(TimerRefusedError),
			);
			expect(received).toEqual([]);

			heldTimers = 0;
			expect(await as(runAsDelivery)(() => cache.get("a"))).toBe("stored");
		},
	);

	it("pass on an error answer without a pause", async () => {
		answer = (response) => {
			response.statusCode = 500;
			response.end("broken");
		};
		const cache = startCache();

		await expect(cache.get("a")).rejects.toThrow(
			"Cache get failed (status 500): broken",
		);
		await expect(cache.set("a", "1")).rejects.toThrow(
			"Cache set failed (status 500): broken",
		);
		expect(received).toHaveLength(2);
	});

	it("send a call again when the service was overloaded", async () => {
		const overloaded = Object.assign(new Error("overloaded"), {
			overloaded: true,
		});
		const flaky = vi
			.fn(service.fetch)
			.mockRejectedValueOnce(overloaded)
			.mockRejectedValueOnce(overloaded);
		expect(await startCache({ fetch: flaky }).get("a")).toBe("stored");
		expect(flaky).toHaveBeenCalledTimes(3);

		const failing = vi.fn(() => Promise.reject(overloaded));
		const cache = startCache({ fetch: failing });
		expect(await outcome(cache.get("a"))).toEqual(unavailable);
		expect(failing).toHaveBeenCalledTimes(3);
		expect(await outcome(cache.get("a"))).toEqual(unavailable);
		expect(failing).toHaveBeenCalledTimes(4);
	});
});

describe("cache calls of deliveries", () => {
	it("have ten seconds for each try", async () => {
		answer = HANG;
		const hanging = startWorker();
		const overloaded = Object.assign(new Error("overloaded"), {
			overloaded: true,
		});
		const flaky = vi.fn(async (_url: string, init?: RequestInit) => {
			const attempt = flaky.mock.calls.length;
			await new Promise((resolve) => setTimeout(resolve, 6000));
			init!.signal!.throwIfAborted();
			if (attempt === 1) {
				throw overloaded;
			}
			return Response.json({ success: true, value: "stored" });
		});
		const slow = startWorker({ fetch: flaky });

		const [{ result, ms }, retried] = await Promise.all([
			timed(() =>
				hanging.runAsDelivery(() =>
					Promise.all([
						outcome(hanging.cache.get("a")),
						outcome(hanging.cache.set("a", "1")),
					]),
				),
			),
			slow.runAsDelivery(() => outcome(slow.cache.get("a"))),
		]);

		expect(result).toEqual([unavailable, unavailable]);
		expect(ms).toBeGreaterThan(9_900);
		expect(ms).toBeLessThan(11_500);
		expect(retried).toEqual({ value: "stored" });
		expect(flaky).toHaveBeenCalledTimes(2);

		answer = VALUE;
		expect(await hanging.cache.get("a")).toBe("stored");
		expect(activeTimers.size).toBe(0);
	}, 20_000);

	it("have ten seconds for both sends after a lost connection", async () => {
		const seen: Record<string, number> = {};
		answer = (response, body) => {
			const first = (seen[body.key!] = (seen[body.key!] ?? 0) + 1) === 1;
			if (first) {
				setTimeout(() => response.destroy(), 4000);
			} else if (body.key === "slow") {
				after(4000, VALUE)(response, body);
			}
		};
		const { cache, runAsDelivery } = startWorker();

		const [slow, stuck] = await runAsDelivery(() =>
			Promise.all(
				["slow", "stuck"].map((key) => timed(() => outcome(cache.get(key)))),
			),
		);

		expect(slow.result).toEqual({ value: "stored" });
		expect(stuck.result).toEqual(unavailable);
		expect(stuck.ms).toBeGreaterThan(9_500);
		expect(stuck.ms).toBeLessThan(11_000);
		expect(seen).toEqual({ slow: 2, stuck: 2 });
		expect(activeTimers.size).toBe(0);
	}, 20_000);

	it("and those of requests do not cost each other the second send", async () => {
		const { cache, runAsDelivery } = startWorker();
		const asRequest: RunAsDelivery = (handler) => handler();
		for (const [failing, next] of [
			[runAsDelivery, asRequest],
			[asRequest, runAsDelivery],
		]) {
			received = [];
			answer = (response, body) =>
				received.length <= 3 ? response.destroy() : VALUE(response, body);
			expect(await outcome(failing(() => cache.get("a")))).toEqual(unavailable);
			expect(received).toHaveLength(2);

			expect(await next(() => cache.get("a"))).toBe("stored");
			expect(received).toHaveLength(4);
		}
	});

	it("get an answer that comes long after a request gave up", async () => {
		answer = after(4000, VALUE);
		const { cache, runAsDelivery } = startWorker();

		const delivery = runAsDelivery(() => timed(() => cache.get("a")));
		const request = await timed(() => outcome(cache.get("a")));

		expect(request.result).toEqual(unavailable);
		expect(request.ms).toBeLessThan(1600);
		expect((await delivery).result).toBe("stored");
		expect(activeTimers.size).toBe(0);
	});

	it("are not stopped by the pause of a request, nor lift it when late", async () => {
		answer = HANG;
		const { cache, runAsDelivery } = startWorker();
		await outcome(cache.get("a"));
		expect(received).toHaveLength(1);

		answer = after(1500, VALUE);
		expect(await runAsDelivery(() => cache.get("a"))).toBe("stored");
		expect(received).toHaveLength(2);

		const paused = await timed(() => outcome(cache.get("a")));
		expect(paused.result).toEqual(unavailable);
		expect(paused.ms).toBeLessThan(100);
		expect(received).toHaveLength(2);
	});

	it("lift the pause of requests when they are answered in time", async () => {
		answer = HANG;
		const { cache, runAsDelivery } = startWorker();
		await outcome(cache.get("a"));

		answer = VALUE;
		await runAsDelivery(() => cache.get("a"));

		expect(await cache.get("a")).toBe("stored");
	});

	it("renew no pause and take no turn from the request that tries again", async () => {
		answer = HANG;
		const { cache, runAsDelivery } = startWorker();
		await outcome(cache.get("a"));
		await close();

		clockOffsetMs += PAUSE_MS;
		answer = VALUE;
		await runAsDelivery(() => outcome(cache.get("a")));

		await listen(port);
		expect(await cache.get("a")).toBe("stored");
	});

	it("do not keep a stuck request waiting with their late answers", async () => {
		const turns: (() => void)[] = [];
		answer = (response, body) => {
			if (body.key === "delivery") {
				turns.push(() => VALUE(response, body));
			}
		};
		const { cache, runAsDelivery } = startWorker();
		// Answered one by one every 200 ms, long after they were sent.
		const deliveries = runAsDelivery(() =>
			Promise.all(Array.from({ length: 12 }, () => cache.get("delivery"))),
		);
		await new Promise((resolve) => setTimeout(resolve, 400));
		const request = timed(() => outcome(cache.get("stuck")));
		await new Promise((resolve) => setTimeout(resolve, 650));
		const working = setInterval(() => turns.shift()?.(), 200);

		const { result, ms } = await request;

		expect(result).toEqual(unavailable);
		expect(ms).toBeLessThan(1600);
		expect(await deliveries).toHaveLength(12);
		clearInterval(working);
	});

	it("belong to the caller, also in work that nothing awaits", async () => {
		answer = after(2500, VALUE);
		const { cache, runAsDelivery } = startWorker();
		const results: Record<string, unknown> = {};
		const work: Promise<void>[] = [];
		const waitUntil = (key: string) => {
			work.push(
				(async () => {
					await new Promise((resolve) => setTimeout(resolve, 50));
					results[key] = await outcome(cache.get(key));
				})(),
			);
		};

		waitUntil("request");
		runAsDelivery(() => waitUntil("delivery"));
		waitUntil("request beside a delivery");
		await Promise.all(work);

		expect(results).toEqual({
			request: unavailable,
			delivery: { value: "stored" },
			"request beside a delivery": unavailable,
		});
	});
});

describe("other bindings", () => {
	interface OtherBindings {
		[call: string]: () => Promise<unknown>;
	}

	function startOthers(): OtherBindings {
		const start = (name: string, initializer: string) =>
			startInstance<Record<string, (...args: unknown[]) => Promise<unknown>>>(
				name,
				initializer,
			)(service, "http://broker/", "host");
		const state = start("state-runtime.js", "initializeState");
		const queue = start("queue-runtime.js", "initializeQueue");
		const timer = start("timer-runtime.js", "initializeTimer");
		const workflow = start("workflow-runtime.js", "initializeWorkflow");
		return {
			"state get": () => state.get("a"),
			"state set": () => state.set("a", "1"),
			"state delete": () => state.delete("a"),
			"queue send": () => queue.send({}),
			"timer set": () => timer.set("a", 1),
			"timer get": () => timer.get("a"),
			"workflow trigger": () => workflow.trigger({}),
		};
	}

	const startFiles = () =>
		startInstance<{ delete: (key: string) => Promise<unknown> }>(
			"fs-runtime.js",
			"initializeFileStorage",
		)(service, "http://broker/", {});

	it("keep their time limit and are never paused", async () => {
		answer = HANG;
		const calls = Object.entries(startOthers());
		const files = outcome(startFiles().delete("a"));

		const waited = await Promise.all(
			calls.map(async ([name, call]) => {
				const { result, ms } = await timed(() => outcome(call()));
				return { name, result, late: ms > 9_900 && ms < 11_500 };
			}),
		);

		expect(waited).toEqual(
			calls.map(([name]) => ({
				name,
				result: { error: expect.any(Error) },
				late: true,
			})),
		);
		// The file service has no limit in the worker at all.
		expect(await Promise.race([files, "still waiting"])).toBe("still waiting");

		received = [];
		answer = VALUE;
		await Promise.all(calls.map(([, call]) => call()));
		expect(received).toHaveLength(calls.length);
		await close();
		expect(await files).toEqual({ error: expect.any(Error) });
	});

	it("wait for an answer that comes after the cache limit", async () => {
		answer = after(1500, VALUE);

		const results = await Promise.all([
			...Object.values(startOthers()).map((call) => outcome(call())),
			outcome(startFiles().delete("a")),
		]);

		expect(results).toHaveLength(8);
		expect(results.filter((result) => "error" in result)).toEqual([]);
	});
});
