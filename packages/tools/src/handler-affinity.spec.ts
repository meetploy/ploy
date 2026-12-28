import dns from "node:dns";
import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logger } from "@meetploy/logger";

import {
	canonicalHandlerHost,
	handlerInternalFetch,
	rankHandlerPods,
	resetHandlerPodCache,
	resolveHandlerInternalUrls,
	resolveHandlerPods,
} from "./handler-affinity.js";
import { xxhash64 } from "./xxhash64.js";

vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const PODS = ["10.0.1.5", "10.0.1.6", "10.0.1.7", "10.0.1.8"];
const HOST = "myapp.meetploy.app";

function stubEnv(overrides: Record<string, string | undefined>): void {
	const env: Record<string, string | undefined> = {
		HANDLER_URL: "http://cluster-ip:80",
		HANDLER_HEADLESS_HOST: undefined,
		HANDLER_EDGE_PORT: undefined,
		HANDLER_INTERNAL_PORT: undefined,
		CUSTOM_DOMAIN: "meetploy.app",
		...overrides,
	};
	for (const [key, value] of Object.entries(env)) {
		vi.stubEnv(key, value);
	}
}

function failedFetch(code: string, syscall?: string): TypeError {
	return new TypeError("fetch failed", {
		cause: Object.assign(new Error(code), { code, syscall }),
	});
}

/** A failure before the request was sent. */
function connectionError(code: string): TypeError {
	return failedFetch(code, "connect");
}

describe("canonicalHandlerHost", () => {
	it("widens a bare project slug to the canonical public host", () => {
		expect(canonicalHandlerHost("myapp", "meetploy.app")).toBe(HOST);
	});

	it("keeps full hosts and strips the port", () => {
		expect(
			canonicalHandlerHost("MyApp.meetploy.app:8080", "meetploy.app"),
		).toBe(HOST);
		expect(
			canonicalHandlerHost("myapp---feature.meetploy.app", "meetploy.app"),
		).toBe("myapp---feature.meetploy.app");
		expect(canonicalHandlerHost("www.example.com", "meetploy.app")).toBe(
			"www.example.com",
		);
	});
});

describe("rankHandlerPods", () => {
	it("orders pods by xxhash64(ip:edgePort + host), highest first", () => {
		// Scores from the Go vectors in xxhash64.spec.ts:
		// .6 → 12072092399410088459, .7 → 11925484662943522720,
		// .5 → 8299748074214341127,  .8 → 7569496927283682286
		expect(rankHandlerPods(PODS, HOST, 8080)).toEqual([
			"10.0.1.6",
			"10.0.1.7",
			"10.0.1.5",
			"10.0.1.8",
		]);
	});

	it("is independent of input order", () => {
		const shuffled = [...PODS].reverse();
		expect(rankHandlerPods(shuffled, HOST, 8080)).toEqual(
			rankHandlerPods(PODS, HOST, 8080),
		);
	});

	it("keys on `<ip>:<edge port>` + host like Caddy's upstream Dial string", () => {
		for (const port of [8080, 9090, 80]) {
			const expected = [...PODS].sort((a, b) =>
				xxhash64(`${b}:${port}${HOST}`) > xxhash64(`${a}:${port}${HOST}`)
					? 1
					: -1,
			);
			expect(rankHandlerPods(PODS, HOST, port)).toEqual(expected);
		}
	});
});

describe("resolveHandlerPods", () => {
	beforeEach(() => {
		resetHandlerPodCache();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("caches the A records for about a second", async () => {
		const resolve4 = vi.spyOn(dns.promises, "resolve4").mockResolvedValue(PODS);

		await expect(resolveHandlerPods("handler.svc")).resolves.toEqual(PODS);
		await resolveHandlerPods("handler.svc");
		expect(resolve4).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1_001);
		await resolveHandlerPods("handler.svc");
		expect(resolve4).toHaveBeenCalledTimes(2);
	});

	it("coalesces concurrent lookups", async () => {
		const resolve4 = vi.spyOn(dns.promises, "resolve4").mockResolvedValue(PODS);

		await Promise.all([
			resolveHandlerPods("handler.svc"),
			resolveHandlerPods("handler.svc"),
		]);
		expect(resolve4).toHaveBeenCalledTimes(1);
	});

	it("returns an empty list on DNS failure and caches that too", async () => {
		const resolve4 = vi
			.spyOn(dns.promises, "resolve4")
			.mockRejectedValue(new Error("ENOTFOUND"));

		await expect(resolveHandlerPods("handler.svc")).resolves.toEqual([]);
		await expect(resolveHandlerPods("handler.svc")).resolves.toEqual([]);
		expect(resolve4).toHaveBeenCalledTimes(1);
	});
});

describe("resolveHandlerInternalUrls", () => {
	beforeEach(() => {
		resetHandlerPodCache();
		stubEnv({});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("uses HANDLER_URL alone when no headless host is configured", async () => {
		const resolve4 = vi.spyOn(dns.promises, "resolve4");
		await expect(resolveHandlerInternalUrls("myapp")).resolves.toEqual([
			"http://cluster-ip:80",
		]);
		expect(resolve4).not.toHaveBeenCalled();
	});

	it("ranks pods for the canonical host and appends the ClusterIP", async () => {
		process.env.HANDLER_HEADLESS_HOST = "handler.svc";
		vi.spyOn(dns.promises, "resolve4").mockResolvedValue(PODS);

		await expect(resolveHandlerInternalUrls("myapp")).resolves.toEqual([
			"http://10.0.1.6:8081",
			"http://10.0.1.7:8081",
			"http://cluster-ip:80",
		]);
	});

	it("honours the port overrides", async () => {
		process.env.HANDLER_HEADLESS_HOST = "handler.svc";
		process.env.HANDLER_EDGE_PORT = "9090";
		process.env.HANDLER_INTERNAL_PORT = "9091";
		vi.spyOn(dns.promises, "resolve4").mockResolvedValue(PODS);

		const [first] = rankHandlerPods(PODS, HOST, 9090);
		const urls = await resolveHandlerInternalUrls(HOST);
		expect(urls[0]).toBe(`http://${first}:9091`);
	});

	it("falls back to HANDLER_URL when DNS fails or returns nothing", async () => {
		process.env.HANDLER_HEADLESS_HOST = "handler.svc";
		vi.spyOn(dns.promises, "resolve4").mockRejectedValue(
			new Error("ENOTFOUND"),
		);
		await expect(resolveHandlerInternalUrls("myapp")).resolves.toEqual([
			"http://cluster-ip:80",
		]);

		resetHandlerPodCache();
		vi.spyOn(dns.promises, "resolve4").mockResolvedValue([]);
		await expect(resolveHandlerInternalUrls("myapp")).resolves.toEqual([
			"http://cluster-ip:80",
		]);
	});
});

describe("handlerInternalFetch", () => {
	const init = {
		method: "POST",
		headers: { "X-Ploy-Host": "myapp" },
		body: JSON.stringify({ hello: "world" }),
	};

	beforeEach(() => {
		resetHandlerPodCache();
		stubEnv({ HANDLER_HEADLESS_HOST: "handler.svc" });
		vi.spyOn(dns.promises, "resolve4").mockResolvedValue(PODS);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("dials the winning pod with the caller's init", async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchMock);

		const response = await handlerInternalFetch(
			"myapp",
			"/_ploy/cron/trigger",
			init,
		);

		expect(response.ok).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			"http://10.0.1.6:8081/_ploy/cron/trigger",
			expect.objectContaining(init),
		);
	});

	it("retries the next-ranked pod, then the ClusterIP", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(connectionError("ECONNREFUSED"))
			.mockRejectedValueOnce(failedFetch("UND_ERR_CONNECT_TIMEOUT"))
			.mockResolvedValueOnce(new Response("ok"));
		vi.stubGlobal("fetch", fetchMock);

		const response = await handlerInternalFetch("myapp", "/_ploy/x", init);

		expect(response.ok).toBe(true);
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			"http://10.0.1.6:8081/_ploy/x",
			"http://10.0.1.7:8081/_ploy/x",
			"http://cluster-ip:80/_ploy/x",
		]);
	});

	it("tells the caller about each candidate it leaves behind", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(connectionError("ECONNREFUSED"))
			.mockRejectedValueOnce(connectionError("ECONNRESET"))
			.mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchMock);
		const onNextCandidate = vi.fn();

		await handlerInternalFetch("myapp", "/_ploy/x", init, onNextCandidate);
		expect(onNextCandidate).toHaveBeenCalledTimes(2);

		await handlerInternalFetch("myapp", "/_ploy/x", init, onNextCandidate);
		expect(onNextCandidate).toHaveBeenCalledTimes(2);
	});

	it("logs why and after how long it leaves a candidate behind", async () => {
		const warn = vi.mocked(logger.warn);
		warn.mockClear();
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(connectionError("ECONNREFUSED"))
			.mockImplementationOnce(async () => {
				await new Promise((resolve) => setTimeout(resolve, 50));
				throw connectionError("ECONNRESET");
			})
			.mockResolvedValue(new Response("ok"));
		vi.stubGlobal("fetch", fetchMock);

		await handlerInternalFetch("myapp", "/_ploy/x", init);

		const [refused, reset] = warn.mock.calls.map(
			([, details]) => details as { code: string; elapsedMs: number },
		);
		expect(refused.code).toBe("ECONNREFUSED");
		expect(refused.elapsedMs).toBeLessThan(40);
		expect(reset.code).toBe("ECONNRESET");
		expect(reset.elapsedMs).toBeGreaterThanOrEqual(45);
	});

	it("throws the last error once every candidate failed", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValue(connectionError("ECONNREFUSED"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			handlerInternalFetch("myapp", "/_ploy/x", init),
		).rejects.toThrow("fetch failed");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it.each([
		["UND_ERR_HEADERS_TIMEOUT", undefined],
		["UND_ERR_SOCKET", undefined],
		["ECONNRESET", "read"],
		["EPIPE", "write"],
		["EHOSTUNREACH", "read"],
	])(
		"does not send a request again that a pod may have received (%s)",
		async (code, syscall) => {
			const fetchMock = vi.fn().mockRejectedValue(failedFetch(code, syscall));
			vi.stubGlobal("fetch", fetchMock);

			await expect(
				handlerInternalFetch("myapp", "/_ploy/x", init),
			).rejects.toThrow("fetch failed");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);

	it("logs the code and duration of every failed call", async () => {
		const warn = vi.mocked(logger.warn);
		warn.mockClear();
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockRejectedValueOnce(connectionError("ECONNREFUSED"))
				.mockRejectedValueOnce(failedFetch("UND_ERR_SOCKET")),
		);

		await expect(
			handlerInternalFetch("myapp", "/_ploy/x", init),
		).rejects.toThrow("fetch failed");

		expect(warn.mock.calls).toEqual([
			[
				"Handler pod unreachable, trying next candidate",
				expect.objectContaining({
					url: "http://10.0.1.6:8081/_ploy/x",
					next: "http://10.0.1.7:8081",
					code: "ECONNREFUSED",
					elapsedMs: expect.any(Number),
				}),
			],
			[
				"Handler call failed",
				expect.objectContaining({
					url: "http://10.0.1.7:8081/_ploy/x",
					code: "UND_ERR_SOCKET",
					elapsedMs: expect.any(Number),
				}),
			],
		]);
	});

	it("gives a real response and leaves Node's other connections alone", async () => {
		const server = createServer((request, response) => request.pipe(response));
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as { port: number };
		stubEnv({ HANDLER_URL: `http://127.0.0.1:${String(port)}` });

		const response = await handlerInternalFetch("myapp", "/_ploy/x", init);

		expect(response).toBeInstanceOf(Response);
		expect(await response.json()).toEqual({ hello: "world" });
		expect(
			Reflect.get(globalThis, Symbol.for("undici.globalDispatcher.2")),
		).toBeUndefined();
		server.closeAllConnections();
		server.close();
	});

	it("returns non-2xx responses without retrying", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response("boom", { status: 503 }));
		vi.stubGlobal("fetch", fetchMock);

		const response = await handlerInternalFetch("myapp", "/_ploy/x", init);

		expect(response.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("does not retry once the caller's signal aborted", async () => {
		const controller = new AbortController();
		const fetchMock = vi.fn().mockImplementation(() => {
			controller.abort();
			return Promise.reject(new DOMException("aborted", "AbortError"));
		});
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			handlerInternalFetch("myapp", "/_ploy/x", {
				...init,
				signal: controller.signal,
			}),
		).rejects.toThrow("aborted");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(logger.warn).toHaveBeenLastCalledWith(
			"Handler call failed",
			expect.objectContaining({ code: "AbortError" }),
		);
	});
});
