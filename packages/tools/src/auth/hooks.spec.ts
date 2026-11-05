import { describe, expect, it, vi } from "vitest";

import {
	AuthHookFailedError,
	createAuthHooks,
	parseAuthHookDecision,
} from "./hooks.js";

describe("parseAuthHookDecision", () => {
	it.each([undefined, null, true, {}, { allow: true }])(
		"allows %j",
		(result) => {
			expect(parseAuthHookDecision(result)).toEqual({
				allow: true,
				message: null,
			});
		},
	);

	it("refuses with a trimmed message", () => {
		expect(parseAuthHookDecision(false)).toEqual({
			allow: false,
			message: null,
		});
		expect(
			parseAuthHookDecision({ allow: false, message: "  Invite only.  " }),
		).toEqual({ allow: false, message: "Invite only." });
	});

	it("replaces metadata only with an object or null", () => {
		expect(parseAuthHookDecision({ metadata: null })).toMatchObject({
			metadata: null,
		});
		expect(parseAuthHookDecision({ metadata: { a: 1 } })).toMatchObject({
			metadata: { a: 1 },
		});
		expect(() => parseAuthHookDecision({ metadata: "x" })).toThrow();
		expect(() =>
			parseAuthHookDecision({ metadata: { a: "x".repeat(2000) } }),
		).toThrow();
		expect(() => parseAuthHookDecision("yes")).toThrow();
	});
});

describe("createAuthHooks", () => {
	it("allows when the worker exports no such hook", async () => {
		const hooks = createAuthHooks({
			call: () =>
				Promise.resolve(Response.json({ success: true, skipped: true })),
		});
		expect(await hooks.before("beforeSignUp", {})).toEqual({
			allow: true,
			message: null,
		});
	});

	it("fails a before hook that does not answer in time", async () => {
		const onError = vi.fn();
		const hooks = createAuthHooks({
			call: (_name, _event, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						reject(signal.reason as Error);
					});
				}),
			onError,
			beforeTimeoutMs: 10,
		});
		await expect(hooks.before("beforeSignIn", {})).rejects.toBeInstanceOf(
			AuthHookFailedError,
		);
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "beforeSignIn did not answer within 10ms",
			}),
			1,
		);
	});

	it("retries an after hook and reports only the last failure", async () => {
		const onError = vi.fn();
		const call = vi
			.fn()
			.mockRejectedValueOnce(new Error("connection refused"))
			.mockResolvedValueOnce(new Response("oops", { status: 502 }))
			.mockResolvedValueOnce(Response.json({ success: true }));
		const hooks = createAuthHooks({ call, onError, retryDelaysMs: [0, 0] });
		await hooks.after("afterSignUp", { id: "e1" });
		expect(call).toHaveBeenCalledTimes(3);
		expect(onError).not.toHaveBeenCalled();

		call.mockImplementation(() =>
			Promise.resolve(
				Response.json({ success: false, error: "boom" }, { status: 500 }),
			),
		);
		await hooks.after("afterSignUp", { id: "e2" });
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({ hook: "afterSignUp", message: "boom" }),
			3,
		);
	});
});

describe("auth hook protocol boundaries", () => {
	it.each([{ allow: "false" }, { allow: 0 }, { allow: null }, { message: 12 }])(
		"rejects malformed decisions %j",
		(value) => {
			expect(() => parseAuthHookDecision(value)).toThrow();
		},
	);
	it("measures metadata in UTF-8 bytes", () => {
		expect(() =>
			parseAuthHookDecision({ metadata: { name: "😀".repeat(300) } }),
		).toThrow();
	});
	it("enforces the deadline even when the transport ignores cancellation", async () => {
		let signal: AbortSignal | undefined;
		const hooks = createAuthHooks({
			call: (_name, _event, input) => {
				signal = input;
				return new Promise<Response>(() => {});
			},
			beforeTimeoutMs: 10,
		});
		const outcome = await Promise.race([
			hooks.before("beforeSignUp", {}).catch((error: unknown) => error),
			new Promise<string>((resolve) =>
				setTimeout(() => resolve("still pending"), 50),
			),
		]);
		expect(outcome).toBeInstanceOf(AuthHookFailedError);
		expect(signal?.aborted).toBe(true);
	});
	it("includes response-body consumption in the deadline", async () => {
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
		const hooks = createAuthHooks({
			call: () =>
				Promise.resolve(
					new Response(
						new ReadableStream<Uint8Array>({
							start(input) {
								controller = input;
							},
						}),
					),
				),
			beforeTimeoutMs: 10,
		});
		try {
			const outcome = await Promise.race([
				hooks.before("beforeSignUp", {}).catch((error: unknown) => error),
				new Promise<string>((resolve) =>
					setTimeout(() => resolve("still pending"), 50),
				),
			]);
			expect(outcome).toBeInstanceOf(AuthHookFailedError);
		} finally {
			expect(controller?.desiredSize).toBe(0);
		}
	});
	it("rejects malformed success envelopes", async () => {
		const hooks = createAuthHooks({
			call: () => Promise.resolve(Response.json({ success: "false" })),
		});
		await expect(hooks.before("beforeSignIn", {})).rejects.toBeInstanceOf(
			AuthHookFailedError,
		);
	});
});

describe("bounded auth hook responses", () => {
	it.each([undefined, "1"])(
		"rejects oversized streamed responses with Content-Length %s",
		async (contentLength) => {
			let cancelled = false;
			let pulls = 0;
			const hooks = createAuthHooks({
				call: () =>
					Promise.resolve(
						new Response(
							new ReadableStream<Uint8Array>({
								pull(controller) {
									pulls++;
									controller.enqueue(
										new TextEncoder().encode(" ".repeat(8192)),
									);
								},
								cancel() {
									cancelled = true;
								},
							}),
							{
								headers: contentLength
									? { "Content-Length": contentLength }
									: {},
							},
						),
					),
			});
			await expect(hooks.before("beforeSignUp", {})).rejects.toThrow(
				"response exceeds 16384 bytes",
			);
			expect(cancelled).toBe(true);
			expect(pulls).toBeLessThan(6);
		},
	);
	it("bounds refusal messages and keeps retry event IDs stable", async () => {
		expect(
			parseAuthHookDecision({ allow: false, message: "x".repeat(2000) })
				.message,
		).toHaveLength(300);
		const events: object[] = [];
		const event = { id: "stable", occurredAt: "2026-01-01T00:00:00Z" };
		await createAuthHooks({
			call: (_name, entry) => {
				events.push(entry);
				return Promise.reject(new Error("retry"));
			},
			retryDelaysMs: [0, 0],
		}).after("afterSignIn", event);
		expect(events).toEqual([event, event, event]);
		expect(events.every((entry) => entry === event)).toBe(true);
	});
});

describe("auth hook transport privacy", () => {
	it("does not include malformed response content in errors or logs", async () => {
		const onError = vi.fn();
		const hooks = createAuthHooks({
			call: () => Promise.resolve(new Response("token123")),
			onError,
		});
		await expect(hooks.before("beforeSignIn", {})).rejects.toThrow(
			"beforeSignIn returned invalid JSON",
		);
		expect(onError).toHaveBeenCalledWith(
			expect.objectContaining({
				message: "beforeSignIn returned invalid JSON",
			}),
			1,
		);
	});
});

describe("elapsed auth hook deadlines", () => {
	it.each(["call", "body"] as const)(
		"fails closed when %s work finishes after the deadline before timers run",
		async (phase) => {
			const clock = vi.spyOn(performance, "now").mockReturnValue(0);
			try {
				const hooks = createAuthHooks({
					beforeTimeoutMs: 10,
					call: () => {
						if (phase === "call") {
							clock.mockReturnValue(20);
						}
						return Promise.resolve(
							new Response(
								new ReadableStream<Uint8Array>({
									pull(controller) {
										if (phase === "body") {
											clock.mockReturnValue(20);
										}
										controller.enqueue(
											new TextEncoder().encode(
												JSON.stringify({ success: true }),
											),
										);
										controller.close();
									},
								}),
							),
						);
					},
				});
				await expect(hooks.before("beforeSignIn", {})).rejects.toMatchObject({
					message: "beforeSignIn did not answer within 10ms",
				});
			} finally {
				clock.mockRestore();
			}
		},
	);
});
