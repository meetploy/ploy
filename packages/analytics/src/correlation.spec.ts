import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as correlation from "./correlation.js";

const id = "10000000-0000-4000-8000-000000000001";
afterEach(() => {
	correlation.clearAnalyticsContext(id);
	vi.unstubAllGlobals();
});

function browser() {
	const window = new EventTarget();
	Object.defineProperty(window, "localStorage", {
		get: () => {
			throw new Error("No local storage");
		},
	});
	Object.defineProperty(window, "sessionStorage", {
		get: () => {
			throw new Error("No session storage");
		},
	});
	vi.stubGlobal("window", window);
	vi.stubGlobal("location", new URL("https://app.example/checkout"));
	vi.stubGlobal("navigator", {});
	return window;
}

describe("keyless correlation public contract", () => {
	it("exports a supported ESM and declaration subpath without adding dependencies", () => {
		const manifest = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		) as {
			exports: Record<string, { types: string; import: string }>;
			dependencies: Record<string, string>;
		};
		expect(manifest.exports["./correlation"]).toEqual({
			types: "./dist/correlation.d.ts",
			import: "./dist/correlation.js",
		});
		expect(manifest.dependencies).toEqual({});
	});
	it("exposes only the three documented helpers", () => {
		expect(Object.keys(correlation).sort()).toEqual([
			"clearAnalyticsContext",
			"correlatedFetch",
			"publishAnalyticsContext",
		]);
	});
	it("publishes only opaque context without a key, event producer or storage access", () => {
		const window = browser();
		const send = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", send);
		const signals: unknown[] = [];
		window.addEventListener("ploy:analytics-context", (event) =>
			signals.push((event as CustomEvent<unknown>).detail),
		);
		correlation.publishAnalyticsContext(id);
		window.dispatchEvent(new Event("ploy:analytics-context-request"));
		expect(signals).toEqual([{ id }, { id }]);
		expect(send).not.toHaveBeenCalled();
		correlation.clearAnalyticsContext(id);
		expect(signals.at(-1)).toEqual({ id: null });
		const count = signals.length;
		window.dispatchEvent(new Event("ploy:analytics-context-request"));
		expect(signals).toHaveLength(count);
	});
	it("leaves normal application fetches untagged until the caller supplies consented context", async () => {
		browser();
		const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", send);
		await correlation.correlatedFetch(undefined, "/api/checkout", {
			headers: { "Ploy-Analytics-Context": id, "X-Ploy-Analytics-Context": id },
		});
		expect(
			new Headers(send.mock.calls[0][1]?.headers).has("Ploy-Analytics-Context"),
		).toBe(false);
		expect(
			new Headers(send.mock.calls[0][1]?.headers).has(
				"X-Ploy-Analytics-Context",
			),
		).toBe(false);
		await correlation.correlatedFetch(id, "/api/checkout", {
			method: "POST",
			body: "order",
		});
		expect(
			new Headers(send.mock.calls[1][1]?.headers).get("Ploy-Analytics-Context"),
		).toBe(id);
		expect(send.mock.calls[1][1]?.redirect).toBe("error");
	});
	it.each([{ globalPrivacyControl: true }, { doNotTrack: "1" }])(
		"suppresses shared context under %j",
		async (privacy) => {
			const window = browser();
			vi.stubGlobal("navigator", privacy);
			const signal = vi.fn();
			window.addEventListener("ploy:analytics-context", signal);
			const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
			vi.stubGlobal("fetch", send);
			correlation.publishAnalyticsContext(id);
			await correlation.correlatedFetch(id, "/api/checkout");
			expect(signal).not.toHaveBeenCalled();
			expect(
				new Headers(send.mock.calls[0][1]?.headers).has(
					"Ploy-Analytics-Context",
				),
			).toBe(false);
		},
	);
	it("ignores identifiers that could contain personal data", async () => {
		const window = browser();
		const signal = vi.fn();
		window.addEventListener("ploy:analytics-context", signal);
		const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", send);
		correlation.publishAnalyticsContext("person@example.invalid");
		await correlation.correlatedFetch(
			"person@example.invalid",
			"/api/checkout",
		);
		expect(signal).not.toHaveBeenCalled();
		expect(
			new Headers(send.mock.calls[0][1]?.headers).has("Ploy-Analytics-Context"),
		).toBe(false);
	});
});
