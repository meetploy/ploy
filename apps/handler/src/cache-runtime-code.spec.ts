import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import { runInNewContext } from "node:vm";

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
const activeTimers = new Set<NodeJS.Timeout>();

/** Evaluates a runtime module once, as one worker instance does. */
function startInstance<Binding>(name: string, initializer: string) {
	const source = (module: string): string =>
		modules[`__ploy_runtime/${module}`].js
			.replaceAll(
				/^import .* from "\.\/(.*)";$/gm,
				(_line, imported: string) =>
					imported === "broker-retry.js" ? source(imported) : "",
			)
			.replaceAll(/^export /gm, "");
	return runInNewContext(`${source(name)}\n${initializer}`, {
		AbortController,
		AbortSignal,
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
			const timer = setTimeout(() => {
				activeTimers.delete(timer);
				callback();
			}, delayMs);
			activeTimers.add(timer);
			return timer;
		},
		clearTimeout: (timer: NodeJS.Timeout) => {
			activeTimers.delete(timer);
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

const service: Service = {
	fetch: (url, init) =>
		fetch(url.replace("http://broker", `http://127.0.0.1:${port}`), init),
};

function startCache(from: Service = service): CacheBinding {
	return startInstance<CacheBinding>("cache-runtime.js", "initializeCache")(
		from,
		"http://broker/cache/",
	);
}

/** Keeps the thread busy, as when a page is rendered. */
function block(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
	activeTimers.clear();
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
		expect(await outcome(cache.get("a"))).toEqual(unavailable);
		expect(received).toHaveLength(0);

		clockOffsetMs += PAUSE_MS;
		expect(await cache.get("a")).toBe("stored");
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
		let answers: Service["fetch"] = () => Promise.reject(new Error("refused"));
		const cache = startCache({ fetch: (...args) => answers(...args) });
		await outcome(cache.get("a"));

		clockOffsetMs += PAUSE_MS;
		// The runtime drops the calls of a request that was cancelled.
		answers = () => new Promise(() => undefined);
		void cache.get("a");
		answers = service.fetch;
		expect(await outcome(cache.get("a"))).toEqual(unavailable);

		clockOffsetMs += PAUSE_MS;
		expect(await cache.get("a")).toBe("stored");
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

		expect((await stuck).result).toEqual(unavailable);
		expect((await stuck).ms).toBeLessThan(1600);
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

	it("keep using the cache after one lost connection right after an answer", async () => {
		const cache = startCache();
		expect(await cache.get("a")).toBe("stored");

		answer = (response) => response.destroy();
		expect(await outcome(cache.get("b"))).toEqual(unavailable);

		answer = VALUE;
		expect(await cache.get("c")).toBe("stored");
	});

	it("pause when connections keep failing after an answer", async () => {
		const cache = startCache();
		expect(await cache.get("a")).toBe("stored");
		await close();

		expect(await outcome(cache.get("b"))).toEqual(unavailable);
		clockOffsetMs += 600;
		expect(await outcome(cache.get("c"))).toEqual(unavailable);

		await listen(port);
		expect(await outcome(cache.get("d"))).toEqual(unavailable);
		expect(received).toEqual(["/cache/get"]);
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

	it.each([60, 300])(
		"have their whole time when the worker computes before the request leaves (answer after %i ms)",
		async (delayMs) => {
			answer = after(delayMs, VALUE);
			const cache = startCache();

			const early = outcome(cache.get("a"));
			block(1300);
			expect(received).toHaveLength(0);

			expect(await early).toEqual({ value: "stored" });
			expect(await cache.get("b")).toBe("stored");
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

	it("send a call again only when the service was overloaded", async () => {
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
