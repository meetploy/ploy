import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ployFetch } from "./config.js";

// ployFetch reads the deployment id from document.documentElement's data-dpl-id
// and only attaches the pin header on same-origin requests.

interface FetchCall {
	input: unknown;
	init?: RequestInit;
}

function setup(dplId: string | null, origin = "https://app.test") {
	const calls: FetchCall[] = [];
	vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
		calls.push({ input, init });
		return Promise.resolve(new Response("ok"));
	});
	vi.stubGlobal("location", { origin, href: `${origin}/page` });
	vi.stubGlobal("document", {
		documentElement: { getAttribute: () => dplId },
	});
	return calls;
}

function pinHeader(init?: RequestInit): string | null {
	return new Headers(init?.headers).get("x-deployment-id");
}

describe("ployFetch", () => {
	beforeEach(() => vi.unstubAllGlobals());
	afterEach(() => vi.unstubAllGlobals());

	it("attaches the pin on same-origin (relative) requests", async () => {
		const calls = setup("dep_1");
		await ployFetch("/api/profile");
		expect(pinHeader(calls[0].init)).toBe("dep_1");
	});

	it("does not attach the pin on cross-origin requests", async () => {
		const calls = setup("dep_1");
		await ployFetch("https://evil.example/x");
		expect(pinHeader(calls[0].init)).toBeNull();
	});

	it("is a no-op when the deployment id attribute is blank", async () => {
		const calls = setup("");
		await ployFetch("/api/profile");
		expect(pinHeader(calls[0].init)).toBeNull();
	});

	it("is a no-op when there is no deployment id", async () => {
		const calls = setup(null);
		await ployFetch("/api/profile");
		expect(pinHeader(calls[0].init)).toBeNull();
	});

	it("preserves headers already on a Request input", async () => {
		const calls = setup("dep_1");
		await ployFetch(
			new Request("https://app.test/api", {
				headers: { authorization: "Bearer t" },
			}),
		);
		const headers = new Headers(calls[0].init?.headers);
		expect(headers.get("authorization")).toBe("Bearer t");
		expect(headers.get("x-deployment-id")).toBe("dep_1");
	});
});
