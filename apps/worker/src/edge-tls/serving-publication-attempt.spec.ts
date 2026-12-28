import { afterEach, describe, expect, it, vi } from "vitest";

import { PublicationAttempt } from "./serving-publication-attempt.js";
import { queryPublicationDns } from "./serving-publication.js";

function registerAttemptTests() {
	afterEach(() => vi.unstubAllGlobals());
	describe("publication operation closure and family facts", () => {
		it("does not close a pending operation even with an early closure receipt", async () => {
			const attempt = new PublicationAttempt();
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const pending = attempt.run(async (operation) => {
				operation.closed();
				await held;
				return {};
			});
			expect(attempt.closed).toBe(false);
			release();
			await pending;
			expect(attempt.closed).toBe(true);
			expect(attempt.requiresIpv6).toBe(false);
		});
		it.each([true, false])(
			"requires an explicit receipt for rejected operations: receipt=%s",
			async (closed) => {
				const attempt = new PublicationAttempt();
				await expect(
					attempt.run(async (operation) => {
						if (closed) {
							operation.closed();
						}
						throw new Error("settled failure");
					}),
				).rejects.toThrow("settled failure");
				expect(attempt.closed).toBe(closed);
				expect(attempt.requiresIpv6).toBe(false);
			},
		);
		it.each([28, 64, 65])(
			"captures type %s before native metadata validation fails",
			async (type) => {
				vi.stubGlobal(
					"fetch",
					vi.fn(
						async () =>
							new Response(
								JSON.stringify({ Answer: [{ type, data: "2001:db8::1" }] }),
								{ headers: { age: "invalid" } },
							),
					),
				);
				const attempt = new PublicationAttempt();
				await expect(
					attempt.run(
						async (operation) =>
							await queryPublicationDns(
								"8.8.8.8",
								"closed.example.test",
								type,
								new AbortController().signal,
								operation,
							),
					),
				).rejects.toThrow("Unknown DNS metadata HTTP age");
				expect(attempt.closed).toBe(true);
				expect(attempt.requiresIpv6).toBe(true);
			},
		);
		it("waits for error-response cancellation before closing the operation", async () => {
			let release!: () => void;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let cancelStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				cancelStarted = resolve;
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(
							new ReadableStream({
								cancel: async () => {
									cancelStarted();
									await held;
								},
							}),
							{ status: 504 },
						),
				),
			);
			const attempt = new PublicationAttempt();
			const pending = attempt.run(
				async (operation) =>
					await queryPublicationDns(
						"8.8.8.8",
						"closed.example.test",
						1,
						new AbortController().signal,
						operation,
					),
			);
			const rejected = expect(pending).rejects.toThrow(
				"DNS metadata lookup failed",
			);
			await started;
			expect(attempt.closed).toBe(false);
			release();
			await rejected;
			expect(attempt.closed).toBe(true);
			expect(attempt.requiresIpv6).toBe(false);
		});
		it("does not claim closure when transport cancellation fails", async () => {
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(
							new ReadableStream({
								cancel: async () => {
									throw new Error("Synthetic cancellation failure");
								},
							}),
							{ status: 504 },
						),
				),
			);
			const attempt = new PublicationAttempt();
			await expect(
				attempt.run(
					async (operation) =>
						await queryPublicationDns(
							"8.8.8.8",
							"closed.example.test",
							1,
							new AbortController().signal,
							operation,
						),
				),
			).rejects.toThrow("DNS metadata lookup failed");
			expect(attempt.closed).toBe(false);
		});
		it.each([false, true])(
			"distinguishes an empty closed body failure from a partial payload: partial=%s",
			async (partial) => {
				let sent = false;
				vi.stubGlobal(
					"fetch",
					vi.fn(
						async () =>
							new Response(
								new ReadableStream({
									pull(controller) {
										if (partial && !sent) {
											sent = true;
											controller.enqueue(
												new TextEncoder().encode(
													'{"Answer":[{"type":28,"data":"2001:db8::1"}',
												),
											);
										} else {
											controller.error(
												new DOMException(
													"Synthetic body timeout",
													"TimeoutError",
												),
											);
										}
									},
								}),
							),
					),
				);
				const attempt = new PublicationAttempt();
				await expect(
					attempt.run(
						async (operation) =>
							await queryPublicationDns(
								"8.8.8.8",
								"closed.example.test",
								28,
								new AbortController().signal,
								operation,
							),
					),
				).rejects.toThrow("Synthetic body timeout");
				expect(attempt.closed).toBe(!partial);
			},
		);
		it.each(["invalid JSON", "oversized JSON"])(
			"retains indeterminate payloads even after transport closure: %s",
			async (failure) => {
				const body =
					failure === "invalid JSON"
						? "{ partial"
						: JSON.stringify({ padding: "x".repeat(65537) });
				vi.stubGlobal(
					"fetch",
					vi.fn(async () => new Response(body)),
				);
				const attempt = new PublicationAttempt();
				await expect(
					attempt.run(
						async (operation) =>
							await queryPublicationDns(
								"8.8.8.8",
								"closed.example.test",
								28,
								new AbortController().signal,
								operation,
							),
					),
				).rejects.toThrow();
				expect(attempt.closed).toBe(false);
			},
		);
	});
}
registerAttemptTests();
