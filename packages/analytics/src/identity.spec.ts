import { afterEach, describe, expect, it, vi } from "vitest";

import { createAnalyticsClient } from "./client.js";
import { clearAnalyticsContext } from "./correlation.js";
import { createAnalyticsServer } from "./server.js";

import type { IngestBatch } from "./wire.js";

const clients: ReturnType<typeof createAnalyticsClient>[] = [];
function setup(
	correlate = false,
	options: Partial<Parameters<typeof createAnalyticsClient>[0]> = {},
) {
	let sequence = 0;
	const send = vi
		.fn<typeof fetch>()
		.mockResolvedValue(new Response(null, { status: 202 }));
	const client = createAnalyticsClient({
		endpoint: "https://analytics.example/ingest",
		publicKey: "pa_pub_fixture",
		correlate,
		requireExplicitConsent: true,
		fetch: send,
		uuid: () =>
			`00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
		...options,
	});
	clients.push(client);
	return {
		client,
		send,
		batch: () =>
			JSON.parse(String(send.mock.calls.at(-1)?.[1]?.body)) as IngestBatch,
	};
}
afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.teardown()));
	vi.unstubAllGlobals();
});

describe("PostHog-style identify without persistent browser identity", () => {
	it("does not identify, allocate IDs or publish context before consent", async () => {
		const { client, send } = setup(true);
		expect(client.identify("user-1", { email: "one@example.invalid" })).toBe(
			false,
		);
		expect(client.getAnonymousId()).toBeUndefined();
		await client.flush();
		expect(send).not.toHaveBeenCalled();
	});
	it("links consented anonymous activity and snapshots explicit user/email/org traits", async () => {
		const { client, batch } = setup();
		client.setConsent(true);
		const id = client.getAnonymousId();
		client.track("SignupStarted");
		const traits = {
			email: "  Person@Example.invalid  ",
			organizationId: " org-1 ",
		};
		expect(client.identify(" user-1 ", traits)).toBe(true);
		traits.email = "different@example.invalid";
		client.track("Purchase");
		await client.flush();
		const events = batch().events;
		expect(events.map((event) => event.name)).toEqual([
			"SignupStarted",
			"$identify",
			"Purchase",
		]);
		expect(new Set(events.map((event) => event.anonymousId))).toEqual(
			new Set([id]),
		);
		expect(events[0].identity).toBeUndefined();
		expect(events[1].identity).toEqual({
			distinctId: "user-1",
			email: "person@example.invalid",
			organizationId: "org-1",
		});
		expect(events[2].identity).toEqual(events[1].identity);
		expect(events[1]).not.toHaveProperty("actorId");
	});
	it("rejects malformed or unexpected identity traits before queueing", () => {
		const { client } = setup();
		client.setConsent(true);
		expect(() => client.identify("")).toThrow();
		expect(() => client.identify("user\n1")).toThrow();
		expect(() =>
			client.identify("user-1", { email: "not-an-email" }),
		).toThrow();
		expect(() => client.identify("user-1", { organizationId: "" })).toThrow();
		const extra = {
			email: "person@example.invalid",
			password: "not-collected",
		};
		expect(() => client.identify("user-1", extra)).toThrow();
	});
	it("rotates and drops pending previous-account data on account changes and resets on logout", async () => {
		const { client, batch } = setup();
		client.setConsent(true);
		client.identify("first-user");
		const first = client.getAnonymousId();
		client.track("BeforeSwitch");
		client.identify("second-user");
		expect(client.getAnonymousId()).not.toBe(first);
		client.track("AfterSwitch");
		await client.flush();
		expect(
			batch().events.every(
				(event) => event.identity?.distinctId === "second-user",
			),
		).toBe(true);
		client.reset();
		client.track("AfterLogout");
		await client.flush();
		expect(batch().events[0].identity).toBeUndefined();
		client.setConsent(false);
		expect(client.identify("third-user")).toBe(false);
	});
	it("supports consented server assertions without pretending they are verified auth", async () => {
		const send = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(null, { status: 202 }));
		const server = createAnalyticsServer({
			endpoint: "https://analytics.example/ingest",
			secretKey: "pa_srv_fixture",
			fetch: send,
		});
		expect(server.identify("context-1", "user-1")).toBe(false);
		server.setConsent(true);
		expect(
			server.identify("context-1", "user-1", { organizationId: "org-1" }),
		).toBe(true);
		await server.teardown({ flush: true });
		const event = (
			JSON.parse(String(send.mock.calls[0][1]?.body)) as IngestBatch
		).events[0];
		expect(event.identity).toEqual({
			distinctId: "user-1",
			organizationId: "org-1",
		});
		expect(event).not.toHaveProperty("actorId");
	});
});

describe("explicit same-origin correlation", () => {
	function browser() {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		vi.stubGlobal("location", new URL("https://app.example/page"));
		return window;
	}
	it("shares opaque context in memory, answers late tracker loads and clears on revoke", () => {
		const window = browser();
		const contexts: unknown[] = [];
		window.addEventListener("ploy:analytics-context", (event) =>
			contexts.push((event as CustomEvent<unknown>).detail),
		);
		const { client } = setup(true);
		client.setConsent(true);
		const id = client.getAnonymousId();
		window.dispatchEvent(new Event("ploy:analytics-context-request"));
		expect(contexts).toEqual([{ id }, { id }]);
		client.identify("private-user", { email: "private@example.invalid" });
		expect(JSON.stringify(contexts)).not.toContain("private");
		client.setConsent(false);
		expect(contexts.at(-1)).toEqual({ id: null });
		const count = contexts.length;
		window.dispatchEvent(new Event("ploy:analytics-context-request"));
		expect(contexts).toHaveLength(count);
	});
	it("does not let an old client revoke another client's active context", () => {
		const window = browser();
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const a = setup(true);
		a.client.setConsent(true);
		const old = a.client.getAnonymousId();
		const b = setup(true);
		b.client.setConsent(true);
		b.client.reset();
		seen.mockClear();
		clearAnalyticsContext(old!);
		expect(seen).not.toHaveBeenCalled();
	});
	it("tags only opt-in same-origin fetches and rejects redirects instead of leaking headers", async () => {
		browser();
		const network = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", network);
		const { client } = setup(true);
		await client.fetch("/api/me");
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).has(
				"Ploy-Analytics-Context",
			),
		).toBe(false);
		client.setConsent(true);
		await client.fetch("/api/purchase", { method: "POST" });
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).get(
				"Ploy-Analytics-Context",
			),
		).toBe(client.getAnonymousId());
		expect(network.mock.calls.at(-1)?.[1]?.redirect).toBe("error");
		await client.fetch("https://other.example/api", {
			headers: { "Ploy-Analytics-Context": "must-not-leak" },
		});
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).has(
				"Ploy-Analytics-Context",
			),
		).toBe(false);
		client.setConsent(false);
		await client.fetch("/api/me");
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).has(
				"Ploy-Analytics-Context",
			),
		).toBe(false);
	});
	it("respects Global Privacy Control and Do Not Track for cross-view linking", async () => {
		const window = browser();
		vi.stubGlobal("navigator", { globalPrivacyControl: true });
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const network = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", network);
		const { client } = setup(true);
		client.setConsent(true);
		await client.fetch("/api/me");
		expect(seen).not.toHaveBeenCalled();
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).has(
				"Ploy-Analytics-Context",
			),
		).toBe(false);
	});
	it("strips caller-injected legacy and current context headers before tagging", async () => {
		browser();
		const network = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", network);
		const { client } = setup(true);
		const injected = {
			"X-Ploy-Analytics-Context": "forged-legacy",
			"Ploy-Analytics-Context": "forged-current",
		};
		const sent = () => new Headers(network.mock.calls.at(-1)?.[1]?.headers);
		await client.fetch("/api/me", { headers: injected });
		expect(sent().has("X-Ploy-Analytics-Context")).toBe(false);
		expect(sent().has("Ploy-Analytics-Context")).toBe(false);
		client.setConsent(true);
		await client.fetch("/api/me", { headers: injected });
		expect(sent().has("X-Ploy-Analytics-Context")).toBe(false);
		expect(sent().get("Ploy-Analytics-Context")).toBe(client.getAnonymousId());
		await client.fetch(
			new Request("https://other.example/api", { headers: injected }),
		);
		expect(sent().has("X-Ploy-Analytics-Context")).toBe(false);
		expect(sent().has("Ploy-Analytics-Context")).toBe(false);
	});
	it("classifies cross-realm Requests by their real URL instead of String(input)", async () => {
		browser();
		const network = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", network);
		const BaseRequest = globalThis.Request;
		vi.stubGlobal("Request", class LocalRequest extends BaseRequest {});
		const { client } = setup(true);
		client.setConsent(true);
		const sent = () => new Headers(network.mock.calls.at(-1)?.[1]?.headers);
		const foreign = new BaseRequest("https://other.example/api", {
			headers: { "X-Ploy-Analytics-Context": "forged-legacy" },
		});
		expect(foreign instanceof globalThis.Request).toBe(false);
		await client.fetch(foreign);
		expect(sent().has("Ploy-Analytics-Context")).toBe(false);
		expect(sent().has("X-Ploy-Analytics-Context")).toBe(false);
		const controller = new AbortController();
		const sameOrigin = new BaseRequest("https://app.example/api/purchase", {
			method: "POST",
			body: "payload",
			headers: { "X-Custom": "kept" },
			signal: controller.signal,
		});
		expect(sameOrigin instanceof globalThis.Request).toBe(false);
		await client.fetch(sameOrigin);
		const [request, init] = network.mock.calls.at(-1) ?? [];
		expect(sent().get("Ploy-Analytics-Context")).toBe(client.getAnonymousId());
		expect(sent().get("X-Custom")).toBe("kept");
		expect(init?.redirect).toBe("error");
		const forwarded = new BaseRequest(request as Request);
		expect(forwarded.url).toBe("https://app.example/api/purchase");
		expect(forwarded.method).toBe("POST");
		expect(await forwarded.text()).toBe("payload");
		const signal = (request as Request).signal;
		expect(signal.aborted).toBe(false);
		controller.abort();
		expect(signal.aborted).toBe(true);
	});
	it("rejects invalid relative input asynchronously when location is unavailable", async () => {
		vi.stubGlobal("location", undefined);
		const network = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", network);
		const { client } = setup(true);
		let pending: Promise<Response> | undefined;
		expect(() => {
			pending = client.fetch("/relative");
		}).not.toThrow();
		expect(pending).toBeInstanceOf(Promise);
		await expect(pending).rejects.toThrow(TypeError);
		expect(network).not.toHaveBeenCalled();
	});
});
describe("automatic signed-in journeys", () => {
	function browser() {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		vi.stubGlobal("location", new URL("https://app.example/page"));
		return window;
	}
	it("starts collection and correlation when the app identifies a signed-in user", async () => {
		const window = browser();
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const { client, batch } = setupDefault();
		expect(client.track("BeforeLogin")).toBe(false);
		expect(seen).not.toHaveBeenCalled();
		expect(client.identify("user-1", { email: "one@example.invalid" })).toBe(
			true,
		);
		expect(seen.mock.calls.at(-1)?.[0].detail).toEqual({
			id: client.getAnonymousId(),
		});
		await client.flush();
		expect(batch().events[0].identity?.distinctId).toBe("user-1");
		client.reset();
		expect(seen.mock.calls.at(-1)?.[0].detail).toEqual({ id: null });
	});
	it("never overrides an explicit withdrawal, including before the first login", () => {
		const { client } = setupDefault();
		client.setConsent(false);
		expect(client.identify("user-1")).toBe(false);
		expect(client.getAnonymousId()).toBeUndefined();
		client.setConsent(true);
		expect(client.identify("user-1")).toBe(true);
		client.setConsent(false);
		expect(client.identify("user-1")).toBe(false);
	});
	it("validates identity before enabling collection", () => {
		const { client } = setupDefault();
		expect(() => client.identify("", { email: "invalid" })).toThrow();
		expect(client.getAnonymousId()).toBeUndefined();
	});
	it("allows applications to require a separate consent step", () => {
		const { client } = setupDefault({ requireExplicitConsent: true });
		expect(client.identify("user-1")).toBe(false);
		client.setConsent(true);
		expect(client.identify("user-1")).toBe(true);
	});
	it("keeps explicit correlation opt-out and browser privacy signals effective", () => {
		const window = browser();
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const optedOut = setupDefault({ correlate: false });
		expect(optedOut.client.identify("user-1")).toBe(true);
		expect(seen).not.toHaveBeenCalled();
		vi.stubGlobal("navigator", { globalPrivacyControl: true });
		const privateBrowser = setupDefault();
		expect(privateBrowser.client.identify("user-2")).toBe(true);
		expect(seen).not.toHaveBeenCalled();
	});
});
function setupDefault(
	options: Partial<Parameters<typeof createAnalyticsClient>[0]> = {},
) {
	return setup(false, {
		requireExplicitConsent: false,
		correlate: undefined,
		...options,
	});
}
describe("signed-in journey boundaries", () => {
	it("does not activate linking when the identification event cannot be queued", () => {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const { client } = setupDefault({ maxQueueSize: 1 });
		client.setConsent(true);
		client.track("QueueFull");
		expect(client.identify("user-1")).toBe(false);
		expect(seen).not.toHaveBeenCalled();
	});
	it("tags default signed-in requests and stops tagging on logout", async () => {
		vi.stubGlobal("location", new URL("https://app.example/page"));
		const network = vi.fn<typeof fetch>().mockResolvedValue(new Response());
		vi.stubGlobal("fetch", network);
		const { client } = setupDefault();
		client.identify("user-1");
		await client.fetch("/api/me");
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).get(
				"Ploy-Analytics-Context",
			),
		).toBe(client.getAnonymousId());
		client.reset();
		await client.fetch("/api/me");
		expect(
			new Headers(network.mock.calls.at(-1)?.[1]?.headers).has(
				"Ploy-Analytics-Context",
			),
		).toBe(false);
	});
	it("honors Do Not Track for automatic signed-in context", () => {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		vi.stubGlobal("navigator", { doNotTrack: "1" });
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const { client } = setupDefault();
		client.identify("user-1");
		expect(seen).not.toHaveBeenCalled();
	});
});
