import { describe, expect, it, vi } from "vitest";

import {
	installFetchRuntimeParity,
	UNSUPPORTED_REDIRECT_MESSAGE,
} from "./dev-fetch.js";

function createTarget() {
	const fetch = vi.fn(
		async (_input: RequestInfo | URL, _init?: RequestInit) =>
			await Promise.resolve(new Response("ok")),
	);
	const target = {
		fetch: fetch as typeof globalThis.fetch,
		Request: globalThis.Request,
	};
	installFetchRuntimeParity(target);
	return { target, fetch };
}

describe("installFetchRuntimeParity", () => {
	it('rejects fetch with redirect: "error" like the deployed runtime', async () => {
		const { target, fetch } = createTarget();

		const pending = target.fetch("https://example.com", {
			method: "POST",
			redirect: "error",
		});

		await expect(pending).rejects.toThrow(TypeError);
		await expect(pending).rejects.toThrow(UNSUPPORTED_REDIRECT_MESSAGE);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("compares the redirect value case-insensitively", async () => {
		const { target } = createTarget();
		await expect(
			target.fetch("https://example.com", {
				redirect: "ERROR" as RequestRedirect,
			}),
		).rejects.toThrow(TypeError);
	});

	it("passes supported options through unchanged", async () => {
		const { target, fetch } = createTarget();
		const init: RequestInit = { method: "POST", redirect: "manual" };

		const response = await target.fetch("https://example.com", init);

		expect(await response.text()).toBe("ok");
		expect(fetch).toHaveBeenCalledWith("https://example.com", init);
		await target.fetch("https://example.com");
		expect(fetch).toHaveBeenLastCalledWith("https://example.com", undefined);
	});

	it('throws synchronously from new Request with redirect: "error"', () => {
		const { target } = createTarget();
		expect(
			() => new target.Request("https://example.com", { redirect: "error" }),
		).toThrow(UNSUPPORTED_REDIRECT_MESSAGE);
	});

	it("keeps Request usable, instanceof-compatible and subclassable", () => {
		const { target } = createTarget();
		const OriginalRequest = globalThis.Request;

		const request = new target.Request("https://example.com", {
			redirect: "manual",
		});
		expect(request.redirect).toBe("manual");
		expect(request).toBeInstanceOf(OriginalRequest);
		expect(new OriginalRequest("https://example.com")).toBeInstanceOf(
			target.Request,
		);

		class AppRequest extends target.Request {
			public readonly tag = "app";
		}
		const sub = new AppRequest("https://example.com");
		expect(sub.tag).toBe("app");
		expect(sub).toBeInstanceOf(OriginalRequest);
		expect(
			() => new AppRequest("https://example.com", { redirect: "error" }),
		).toThrow(TypeError);
	});

	it("installs only once", async () => {
		const { target, fetch } = createTarget();
		const wrapped = target.fetch;

		installFetchRuntimeParity(target);

		expect(target.fetch).toBe(wrapped);
		await target.fetch("https://example.com");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
