import { readFileSync } from "node:fs";

import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { executionSignedBytes } from "@meetploy/sandbox-core";
import { executionInitialLifecycleRequestSchema } from "@meetploy/sandbox-core/initial-lifecycle";

import { createExecutionInitialGateway } from "./execution-initial.js";

const goldenCases = JSON.parse(
	readFileSync(
		new URL(
			"../../../../packages/sandbox-core/src/execution-initial-lifecycle.vectors.json",
			import.meta.url,
		),
		"utf8",
	),
) as {
	cases: Array<{
		name: string;
		request: unknown;
		response: unknown;
		carrier: { request: unknown; config?: string };
	}>;
};

const saved = {
	url: process.env.SANDBOX_URL,
	token: process.env.SANDBOX_AUTH_TOKEN,
};
function app() {
	return new Hono().route(
		"/execution-backends",
		createExecutionInitialGateway(),
	);
}
function frame(action: "describe" | "start" | "read" = "describe") {
	const vector = goldenCases.cases.find((value) => value.name === action);
	const start = goldenCases.cases.find((value) => value.name === "start");
	if (!vector || !start?.carrier.config) {
		throw Error("PUBLIC golden fixture missing");
	}
	const request = executionInitialLifecycleRequestSchema.parse(vector.request);
	return {
		request,
		body: executionSignedBytes(vector.carrier).toString("utf8"),
		response: executionSignedBytes(vector.response).toString("utf8"),
		token: JSON.parse(start.carrier.config).token as string,
	};
}
function incoming(
	body: BodyInit | null,
	signal?: AbortSignal,
	url = "https://api-fixture.invalid/execution-backends/initial",
) {
	return new Request(url, {
		method: "POST",
		body,
		signal,
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer PUBLIC-caller-session",
			Cookie: "PUBLIC-user-cookie",
		},
		duplex: "half",
	} as RequestInit & { duplex: "half" });
}
function gatewayTests() {
	beforeEach(() => {
		process.env.SANDBOX_URL = "http://127.0.0.1:39999";
		process.env.SANDBOX_AUTH_TOKEN = "PUBLIC-internal-token";
		vi.spyOn(Date, "now").mockReturnValue(2010);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});
	afterAll(() => {
		if (saved.url === undefined) {
			delete process.env.SANDBOX_URL;
		} else {
			process.env.SANDBOX_URL = saved.url;
		}
		if (saved.token === undefined) {
			delete process.env.SANDBOX_AUTH_TOKEN;
		} else {
			process.env.SANDBOX_AUTH_TOKEN = saved.token;
		}
	});
	it("rejects injected composition arguments without creating a caller permit", () => {
		expect(() =>
			Reflect.apply(createExecutionInitialGateway, undefined, [
				{ transport: () => {} },
			]),
		).toThrow("EXECUTION_INITIAL_UNAVAILABLE");
	});
	it.each([
		undefined,
		"",
		"ftp://127.0.0.1:39999",
		"http://user:password@127.0.0.1:39999",
		"http://127.0.0.1:39999/wrong",
		"http://127.0.0.1:39999/?query=1",
		"http://127.0.0.1:39999/#fragment",
	])("fails closed without explicit valid server origin %s", async (value) => {
		if (value === undefined) {
			delete process.env.SANDBOX_URL;
		} else {
			process.env.SANDBOX_URL = value;
		}
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		const request = incoming(frame().body),
			response = await app().fetch(request);
		expect(response.status).toBe(503);
		expect(request.bodyUsed).toBe(false);
		expect(fetcher).not.toHaveBeenCalled();
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});
	it.each([undefined, "", " "])(
		"requires the existing server transport token %s before reading a body",
		async (value) => {
			if (value === undefined) {
				delete process.env.SANDBOX_AUTH_TOKEN;
			} else {
				process.env.SANDBOX_AUTH_TOKEN = value;
			}
			const fetcher = vi.fn();
			vi.stubGlobal("fetch", fetcher);
			const request = incoming(frame().body);
			expect((await app().fetch(request)).status).toBe(503);
			expect(request.bodyUsed).toBe(false);
			expect(fetcher).not.toHaveBeenCalled();
		},
	);
	it("relays exact private carrier bytes once to the fixed target with no caller headers or redirect", async () => {
		const f = frame("start"),
			fetcher = vi.fn(
				async () =>
					new Response(f.response, {
						headers: {
							"Content-Type": "application/json",
							"Set-Cookie": "PUBLIC-must-not-forward",
							Location: "https://wrong.invalid",
						},
					}),
			);
		vi.stubGlobal("fetch", fetcher);
		const response = await app().fetch(incoming(f.body));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(f.response);
		expect(fetcher).toHaveBeenCalledTimes(1);
		const [url, options] = fetcher.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(url).toBe(
			"http://127.0.0.1:39999/v1/sandboxes/_private_execution/initial",
		);
		expect(options.method).toBe("POST");
		expect(options.redirect).toBe("error");
		expect(options.headers).toEqual({
			"Content-Type": "application/json",
			Authorization: "Bearer PUBLIC-internal-token",
		});
		expect(new TextDecoder().decode(options.body as ArrayBuffer)).toBe(f.body);
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(response.headers.get("Location")).toBeNull();
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});
	it("never exposes reflected private error text or retries a failed dispatch", async () => {
		const f = frame("start"),
			secret = f.token;
		let cancelled = false;
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(secret));
			},
			cancel() {
				cancelled = true;
			},
		});
		const fetcher = vi.fn(async () => new Response(body, { status: 502 }));
		vi.stubGlobal("fetch", fetcher);
		const response = await app().fetch(incoming(f.body));
		expect(response.status).toBe(502);
		expect(await response.text()).not.toContain(secret);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(cancelled).toBe(true);
	});
	it.each([
		"malformed",
		"duplicate",
		"control-config",
		"unknown",
		"utf8",
		"oversize",
	])(
		"rejects invalid %s framing without a transport dispatch",
		async (kind) => {
			const f = frame(),
				fetcher = vi.fn();
			vi.stubGlobal("fetch", fetcher);
			let body: BodyInit = f.body;
			if (kind === "malformed") {
				body = "{PRIVATE-marker";
			}
			if (kind === "duplicate") {
				body = `{"request":${JSON.stringify(f.request)},"request":${JSON.stringify(f.request)}}`;
			}
			if (kind === "control-config") {
				body = JSON.stringify({ request: f.request, config: "PRIVATE-marker" });
			}
			if (kind === "unknown") {
				body = JSON.stringify({
					request: f.request,
					target: "https://wrong.invalid",
				});
			}
			if (kind === "utf8") {
				body = new Uint8Array([255]);
			}
			if (kind === "oversize") {
				body = "x".repeat(131073);
			}
			const response = await app().fetch(incoming(body));
			expect(response.status).toBe(503);
			expect(fetcher).not.toHaveBeenCalled();
			expect(await response.text()).not.toContain("PRIVATE-marker");
		},
	);
	it.each(["malformed", "oversize", "redirect"])(
		"sanitizes invalid %s upstream responses without retry",
		async (kind) => {
			const f = frame(),
				fetcher = vi.fn(async () =>
					kind === "redirect"
						? new Response(null, {
								status: 307,
								headers: { Location: "https://wrong.invalid" },
							})
						: new Response(
								kind === "oversize"
									? "x".repeat(65537)
									: "PRIVATE-reflected-token",
								{ status: 200 },
							),
				);
			vi.stubGlobal("fetch", fetcher);
			const response = await app().fetch(incoming(f.body));
			expect(response.status).toBe(503);
			expect(fetcher).toHaveBeenCalledTimes(1);
			expect(await response.text()).not.toContain("PRIVATE-reflected-token");
		},
	);
	it("preserves one original READ budget across headers and body with a frozen wall clock", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const f = frame("read");
		let headers!: (response: Response) => void;
		let bodyCancelled = false;
		const fetcher = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					headers = resolve;
				}),
		);
		vi.stubGlobal("fetch", fetcher);
		const pending = app().fetch(incoming(f.body));
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		await vi.advanceTimersByTimeAsync(800);
		headers(
			new Response(
				new ReadableStream({
					cancel() {
						bodyCancelled = true;
					},
				}),
			),
		);
		await vi.advanceTimersByTimeAsync(190);
		const response = await pending;
		expect(response.status).toBe(503);
		expect(bodyCancelled).toBe(true);
		expect(
			(fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].signal
				?.aborted,
		).toBe(true);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it("aborts an in-flight relay when the original caller disconnects", async () => {
		const f = frame(),
			controller = new AbortController();
		const fetcher = vi.fn(
			(_url: string, options: RequestInit) =>
				new Promise<Response>((_resolve, reject) =>
					options.signal?.addEventListener(
						"abort",
						() => reject(Error("PRIVATE-network-cause")),
						{ once: true },
					),
				),
		);
		vi.stubGlobal("fetch", fetcher);
		const pending = app().fetch(incoming(f.body, controller.signal));
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		controller.abort();
		const response = await pending;
		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain("PRIVATE-network-cause");
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it("rejects methods and URL aliases without forwarding", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		expect(
			(
				await app().request(
					"https://api-fixture.invalid/execution-backends/initial",
					{ method: "GET" },
				)
			).status,
		).toBe(404);
		for (const suffix of ["?target=https://wrong.invalid", "/stop"]) {
			expect(
				(
					await app().fetch(
						incoming(
							frame().body,
							undefined,
							"https://api-fixture.invalid/execution-backends/initial" + suffix,
						),
					)
				).status,
			).toBe(404);
		}
		expect(fetcher).not.toHaveBeenCalled();
	});
	it.each(["abort", "deadline"] as const)(
		"cancels a late acquired response body after original %s without replay",
		async (kind) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const f = frame("read"),
				controller = new AbortController();
			let deliver!: (response: Response) => void,
				cancelled = 0;
			const fetcher = vi.fn(
				() =>
					new Promise<Response>((resolve) => {
						deliver = resolve;
					}),
			);
			vi.stubGlobal("fetch", fetcher);
			const pending = app().fetch(incoming(f.body, controller.signal));
			await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
			if (kind === "abort") {
				controller.abort();
			} else {
				await vi.advanceTimersByTimeAsync(1000);
			}
			expect((await pending).status).toBe(503);
			deliver(
				new Response(
					new ReadableStream({
						cancel() {
							cancelled++;
						},
					}),
				),
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(cancelled).toBe(1);
			expect(fetcher).toHaveBeenCalledTimes(1);
		},
	);
}
describe(
	"fixed private INITIAL public relay framing (not Host authority)",
	gatewayTests,
);
