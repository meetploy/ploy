import { afterEach, describe, expect, it, vi } from "vitest";

import { createAnalyticsClient } from "./client.js";
import { createAnalyticsServer } from "./server.js";
import { MAX_BATCH_BYTES, normalizeBrowserContext } from "./wire.js";

import type { AnalyticsClientOptions } from "./client.js";
import type { IngestBatch } from "./wire.js";

const clients: ReturnType<typeof createAnalyticsClient>[] = [];
function setup(overrides: Partial<AnalyticsClientOptions> = {}) {
	let sequence = 0;
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValue(new Response(null, { status: 202 }));
	const client = createAnalyticsClient({
		endpoint: "https://analytics.example/v1/product-analytics/ingest",
		publicKey: "pa_pub_example",
		fetch,
		uuid: () =>
			`00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
		now: () => Date.parse("2026-01-01T00:00:00Z"),
		...overrides,
	});
	clients.push(client);
	return { client, fetch };
}
function body(
	fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>,
	index = 0,
): IngestBatch {
	return JSON.parse(String(fetch.mock.calls[index][1]?.body)) as IngestBatch;
}
afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.teardown()));
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
describe("consent and identity privacy", () => {
	it("starts disabled and touches no browser persistence or identity factory before consent", async () => {
		const uuid = vi.fn(() => "00000000-0000-4000-8000-000000000001");
		const getItem = vi.fn(() => {
			throw new Error("Storage is forbidden");
		});
		vi.stubGlobal("localStorage", { getItem });
		vi.stubGlobal("sessionStorage", { getItem });
		const { client, fetch } = setup({ uuid });
		expect(client.track("Anything", { key: "value" })).toBe(false);
		await client.flush();
		expect(fetch).not.toHaveBeenCalled();
		expect(uuid).not.toHaveBeenCalled();
		expect(getItem).not.toHaveBeenCalled();
		client.setConsent(true);
		expect(client.track("Anything")).toBe(true);
		await client.flush();
		expect(getItem).not.toHaveBeenCalled();
	});
	it("only sends allowlisted anonymous fields and no automatic URL, query, user or group claims", async () => {
		vi.stubGlobal("location", {
			href: "https://example.com/private?email=secret@example.com",
		});
		const { client, fetch } = setup();
		client.setConsent(true);
		client.track("custom.event", { feature: "notes" });
		await client.flush();
		const payload = body(fetch);
		expect(payload).toMatchObject({
			version: 1,
			consent: true,
			events: [
				{ name: "custom.event", version: 1, properties: { feature: "notes" } },
			],
		});
		expect(Object.keys(payload.events[0]).sort()).toEqual([
			"anonymousId",
			"id",
			"name",
			"properties",
			"timestamp",
			"version",
		]);
		expect(JSON.stringify(payload)).not.toContain("secret");
		expect(fetch.mock.calls[0][1]).toMatchObject({
			credentials: "omit",
			redirect: "manual",
			referrerPolicy: "no-referrer",
		});
	});
	it("normalizes explicitly requested campaign and referrer context, excluding query, fragment, credentials and PII-like campaign input", () => {
		expect(
			normalizeBrowserContext(
				"https://example.com/docs?utm_source=newsletter&utm_campaign=launch&utm_term=mail%40example.com&email=secret#fragment",
				"https://name:password@referrer.example/private?token=secret#fragment",
			),
		).toEqual({
			page: { path: "/docs", referrer: "https://referrer.example" },
			campaign: { source: "newsletter", campaign: "launch" },
		});
		expect(normalizeBrowserContext("file:///private", "invalid")).toEqual({});
	});
	it("reset clears queue and rotates identity, revoke clears all queued state and repeated grants do not lose events", async () => {
		const { client, fetch } = setup();
		client.setConsent(true);
		client.track("BeforeReset");
		client.reset();
		client.track("AfterReset");
		client.setConsent(true);
		await client.flush();
		expect(body(fetch).events.map((event) => event.name)).toEqual([
			"AfterReset",
		]);
		const previous = body(fetch).events[0].anonymousId;
		client.track("BeforeRevoke");
		client.setConsent(false);
		await client.flush();
		expect(fetch).toHaveBeenCalledTimes(1);
		client.setConsent(true);
		client.track("NewConsent");
		await client.flush();
		expect(body(fetch, 1).events[0].anonymousId).not.toBe(previous);
	});
	it("revocation before the asynchronous send prevents even the pending network call", async () => {
		const { client, fetch } = setup();
		client.setConsent(true);
		client.track("Pending");
		const flushing = client.flush();
		client.setConsent(false);
		await flushing;
		expect(fetch).not.toHaveBeenCalled();
	});
	it("requires distinct browser/server keys and strips unexpected identity fields at runtime", async () => {
		expect(() => setup({ publicKey: "pa_srv_secret" })).toThrow("publish-only");
		expect(() =>
			createAnalyticsServer({
				endpoint: "https://example.com",
				secretKey: "pa_pub_public",
			}),
		).toThrow("secret");
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(new Response(null, { status: 202 }));
		const server = createAnalyticsServer({
			endpoint: "https://example.com",
			secretKey: "pa_srv_secret",
			fetch,
		});
		expect(server.track("ServerEvent", { anonymousId: "opaque" })).toBe(false);
		server.setConsent(true);
		const input = {
			anonymousId: "opaque",
			userId: "not-trusted",
			groups: { org: "not-trusted" },
		};
		server.track("ServerEvent", input);
		await server.teardown({ flush: true });
		expect(body(fetch).events[0]).not.toHaveProperty("userId");
		expect(body(fetch).events[0]).not.toHaveProperty("groups");
	});
	it("sends revenue on server events and validates its sign", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(new Response(null, { status: 202 }));
		const server = createAnalyticsServer({
			endpoint: "https://example.com",
			secretKey: "pa_srv_secret",
			fetch,
		});
		server.setConsent(true);
		const revenue = { amountMinor: 1999, currency: "USD" };
		expect(server.track("Purchase", { anonymousId: "a", revenue })).toBe(true);
		expect(
			server.track("$refund", {
				anonymousId: "a",
				revenue: { amountMinor: -500, currency: "USD" },
			}),
		).toBe(true);
		expect(() =>
			server.track("$refund", { anonymousId: "a", revenue }),
		).toThrow("Revenue");
		expect(() => server.track("$purchase", { anonymousId: "a" })).toThrow(
			"requires revenue",
		);
		await server.teardown({ flush: true });
		expect(body(fetch).events.map((e) => [e.name, e.revenue])).toEqual([
			["Purchase", revenue],
			["$refund", { amountMinor: -500, currency: "USD" }],
		]);
	});
});
describe("bounded deterministic delivery", () => {
	it("retries transient failures with stable event IDs and an unchanged body", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({ retryDelayMs: 1 });
		fetch
			.mockRejectedValueOnce(new Error("network"))
			.mockResolvedValueOnce(new Response(null, { status: 429 }));
		client.setConsent(true);
		client.track("Retried");
		const pending = client.flush();
		expect(client.flush()).toBe(pending);
		await vi.advanceTimersByTimeAsync(10);
		expect(await pending).toEqual({ sent: 1, dropped: 0, pending: 0 });
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(fetch.mock.calls.map((call) => call[1]?.body)).toEqual(
			Array(3).fill(fetch.mock.calls[0][1]?.body),
		);
	});
	it("does not retry permanent failures and bounds network attempts even if injected fetch ignores abort", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({
			timeoutMs: 10,
			retryDelayMs: 1,
			maxAttempts: 2,
		});
		client.setConsent(true);
		client.track("Permanent");
		fetch.mockResolvedValueOnce(new Response(null, { status: 400 }));
		expect(await client.flush()).toEqual({ sent: 0, dropped: 1, pending: 0 });
		expect(fetch).toHaveBeenCalledTimes(1);
		fetch.mockImplementation(() => new Promise<Response>(() => {}));
		client.track("Timeout");
		const pending = client.flush();
		await vi.advanceTimersByTimeAsync(30);
		expect(await pending).toEqual({ sent: 0, dropped: 1, pending: 0 });
		expect(fetch).toHaveBeenCalledTimes(3);
	});
	it("bounds total queued/inflight events and batches by event count and UTF-8 bytes", async () => {
		const { client, fetch } = setup({ maxQueueSize: 100 });
		client.setConsent(true);
		for (let i = 0; i < 100; i++) {
			expect(
				client.track(
					"Large",
					Object.fromEntries(
						Array.from({ length: 20 }, (_, k) => [`key${k}`, "界".repeat(200)]),
					),
				),
			).toBe(true);
		}
		expect(client.track("Overflow")).toBe(false);
		const result = await client.flush();
		expect(result.sent).toBe(100);
		for (const call of fetch.mock.calls) {
			const encoded = String(call[1]?.body);
			expect(new TextEncoder().encode(encoded).byteLength).toBeLessThanOrEqual(
				MAX_BATCH_BYTES,
			);
			expect(
				(JSON.parse(encoded) as IngestBatch).events.length,
			).toBeLessThanOrEqual(20);
		}
	});
	it("enforces scalar property limits, path privacy, configuration bounds, and HTTPS", () => {
		const { client } = setup();
		client.setConsent(true);
		expect(() => client.track("Invalid name")).toThrow("name");
		expect(() => client.track("Valid", { amount: Infinity })).toThrow(
			"scalars",
		);
		expect(() => client.track("Valid", { text: "x".repeat(257) })).toThrow(
			"scalars",
		);
		expect(() =>
			client.track("Valid", {}, { page: { path: "/path?secret=value" } }),
		).toThrow("query");
		expect(() => setup({ endpoint: "http://external.example.com" })).toThrow(
			"HTTPS",
		);
		expect(() => setup({ maxAttempts: 1000 })).toThrow("integer");
	});
	it("teardown cancels timers and in-flight requests without further retry or identity creation", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({ retryDelayMs: 1 });
		fetch.mockImplementation(() => new Promise<Response>(() => {}));
		client.setConsent(true);
		client.track("Pending");
		const flushing = client.flush();
		await Promise.resolve();
		await client.teardown();
		await flushing;
		await vi.advanceTimersByTimeAsync(60000);
		expect(fetch).toHaveBeenCalledTimes(1);
		client.setConsent(true);
		expect(client.track("AfterDestroy")).toBe(false);
	});
});

describe("flush lifecycle deadlines", () => {
	it("bounds a whole flush and teardown independently of a long per-request timeout", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({
			timeoutMs: 30000,
			flushTimeoutMs: 20,
			batchSize: 1,
		});
		fetch.mockImplementation(() => new Promise<Response>(() => {}));
		client.setConsent(true);
		client.track("First");
		client.track("Second");
		const pending = client.teardown({ flush: true });
		await vi.advanceTimersByTimeAsync(21);
		expect(await pending).toEqual({ sent: 0, dropped: 2, pending: 0 });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});
	it("aborts retry backoff immediately when consent is revoked", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({ retryDelayMs: 10000 });
		fetch.mockResolvedValue(new Response(null, { status: 503 }));
		client.setConsent(true);
		client.track("Transient");
		const pending = client.flush();
		await vi.advanceTimersByTimeAsync(1);
		client.setConsent(false);
		await pending;
		await vi.advanceTimersByTimeAsync(20000);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("immutable configuration and immediate identity reset", () => {
	it("never rereads a mutated caller endpoint when sending a server secret", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(new Response(null, { status: 202 }));
		const options = {
			endpoint: "https://trusted.example/ingest",
			secretKey: "pa_srv_secret",
			fetch,
		};
		const server = createAnalyticsServer(options);
		options.endpoint = "http://untrusted.example/collect";
		server.setConsent(true);
		server.track("Captured", { anonymousId: "opaque" });
		await server.teardown({ flush: true });
		expect(fetch.mock.calls[0][0]).toBe("https://trusted.example/ingest");
	});
	it("immediately releases cancelled in-flight capacity on revoke and regrant", async () => {
		const { client, fetch } = setup({ maxQueueSize: 1 });
		fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
		client.setConsent(true);
		client.track("BeforeRevoke");
		const pending = client.flush();
		await Promise.resolve();
		client.setConsent(false);
		client.setConsent(true);
		expect(client.track("AfterRegrant")).toBe(true);
		await pending;
		expect((await client.flush()).sent).toBe(1);
	});
	it("server repeated consent grants are idempotent through the public API", async () => {
		const fetch = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValue(new Response(null, { status: 202 }));
		const server = createAnalyticsServer({
			endpoint: "https://trusted.example/ingest",
			secretKey: "pa_srv_secret",
			fetch,
		});
		server.setConsent(true);
		server.track("Preserved", { anonymousId: "opaque" });
		server.setConsent(true);
		expect((await server.teardown({ flush: true })).sent).toBe(1);
	});
});
