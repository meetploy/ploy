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
