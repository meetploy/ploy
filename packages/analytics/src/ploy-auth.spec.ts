import { afterEach, describe, expect, it, vi } from "vitest";

import { createPloyAuthAnalyticsClient } from "./ploy-auth.js";

import type { PloyAuthAnalyticsOptions } from "./ploy-auth.js";
import type { IngestBatch } from "./wire.js";

const now = Date.parse("2026-01-01T00:00:00Z");
const clients: ReturnType<typeof createPloyAuthAnalyticsClient>[] = [];
const consentToken = "c".repeat(43);
function json(value: unknown, status = 200): Response {
	return Response.json(value, { status });
}
function setup(overrides: Partial<PloyAuthAnalyticsOptions> = {}) {
	let sequence = 0;
	let grantSequence = 0;
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockImplementation(async (input) => {
			const url = String(input);
			if (url.endsWith("/consent")) {
				return json({
					consentToken,
					expiresAt: new Date(now + 900000).toISOString(),
				});
			}
			if (url.endsWith("/grant")) {
				return json({
					grant: String(++grantSequence).padStart(43, "g"),
					expiresAt: new Date(now + 60000).toISOString(),
				});
			}
			if (url.endsWith("/revoke")) {
				return json({ success: true });
			}
			return json({ accepted: 1, duplicates: 0 }, 202);
		});
	const client = createPloyAuthAnalyticsClient({
		authOrigin: "https://app.example",
		endpoint: "https://analytics.example/v1/product-analytics/ingest",
		publicKey: "pa_pub_example",
		requireExplicitConsent: true,
		fetch,
		now: () => now,
		uuid: () =>
			`00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
		...overrides,
	});
	clients.push(client);
	return { client, fetch };
}
function calls(
	fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>,
	action: string,
) {
	return fetch.mock.calls.filter(([url]) => String(url).endsWith(`/${action}`));
}
function payload(init?: RequestInit): Record<string, unknown> {
	return JSON.parse(String(init?.body)) as Record<string, unknown>;
}
afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.teardown()));
	vi.useRealTimers();
});
describe("explicit optional Ploy Auth identity adapter", () => {
	it("requires separate collection and identity consent, never silently identifies anonymous events", async () => {
		const { client, fetch } = setup();
		await expect(client.identifyPloyAuth()).rejects.toThrow(
			"collection consent",
		);
		expect(client.track("BeforeConsent")).toBe(false);
		await client.setConsent(true);
		client.track("Anonymous");
		await client.flush();
		expect(calls(fetch, "consent")).toHaveLength(0);
		expect(fetch.mock.calls[0][1]?.credentials).toBe("omit");
		const anonymous = (
			payload(fetch.mock.calls[0][1]) as unknown as IngestBatch
		).events[0].anonymousId;
		client.track("UnsentAnonymous");
		await client.identifyPloyAuth();
		client.track("Verified");
		await client.flush();
		const consent = payload(calls(fetch, "consent")[0][1]);
		expect(consent).toEqual({ consent: true, anonymousId: expect.any(String) });
		expect(consent.anonymousId).not.toBe(anonymous);
		const submitted = payload(calls(fetch, "events")[0][1]);
		const batch = submitted.batch as IngestBatch;
		expect(batch.events.map((event) => event.name)).toEqual(["Verified"]);
		expect(batch.events[0].anonymousId).toBe(consent.anonymousId);
		expect(submitted).not.toHaveProperty("userId");
		expect(calls(fetch, "grant").map(([, init]) => payload(init))).toEqual([
			{ consentToken },
		]);
		for (const [, init] of fetch.mock.calls.slice(1)) {
			expect(init?.credentials).toBe("include");
			expect(init?.headers).not.toHaveProperty("authorization");
		}
	});
	it("acquires a fresh single-use grant on retry without renewing identity consent or event IDs", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({ retryDelayMs: 1 });
		await client.setConsent(true);
		await client.identifyPloyAuth();
		const original = fetch.getMockImplementation()!;
		let attempted = false;
		fetch.mockImplementation(async (input, init) => {
			if (String(input).endsWith("/events") && !attempted) {
				attempted = true;
				return new Response(null, { status: 503 });
			}
			return await original(input, init);
		});
		client.track("RetriedVerified");
		const result = client.flush();
		await vi.advanceTimersByTimeAsync(10);
		expect((await result).sent).toBe(1);
		expect(calls(fetch, "consent")).toHaveLength(1);
		expect(calls(fetch, "grant")).toHaveLength(2);
		const submitted = calls(fetch, "events").map(([, init]) => payload(init));
		expect(submitted[0].grant).not.toBe(submitted[1].grant);
		expect(submitted[0].batch).toEqual(submitted[1].batch);
	});
	it("revoke purges queued identity data and returns to a fresh anonymous identity without aliasing", async () => {
		const { client, fetch } = setup();
		await client.setConsent(true);
		await client.identifyPloyAuth();
		const verifiedId = payload(calls(fetch, "consent")[0][1]).anonymousId;
		client.track("QueuedVerified");
		await client.resetPloyAuth();
		client.track("FreshAnonymous");
		await client.flush();
		expect(calls(fetch, "revoke").map(([, init]) => payload(init))).toEqual([
			{ consent: false },
		]);
		expect(calls(fetch, "events")).toHaveLength(0);
		const anonymousBatch = payload(
			fetch.mock.calls.at(-1)?.[1],
		) as unknown as IngestBatch;
		expect(anonymousBatch.events[0].anonymousId).not.toBe(verifiedId);
		expect(anonymousBatch.events[0].name).toBe("FreshAnonymous");
	});
	it("blocks after a cross-tab/session revocation and never falls back or auto-renews consent", async () => {
		const { client, fetch } = setup();
		await client.setConsent(true);
		await client.identifyPloyAuth();
		fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
		client.track("RevokedElsewhere");
		await client.flush();
		expect(client.track("MustNotDowngrade")).toBe(false);
		expect(calls(fetch, "consent")).toHaveLength(1);
		expect(calls(fetch, "events")).toHaveLength(0);
	});
	it("revoking all consent disables collection and revokes the full session, not a client-claimed user", async () => {
		const { client, fetch } = setup();
		await client.setConsent(true);
		await client.identifyPloyAuth();
		client.track("Queued");
		await client.setConsent(false);
		expect(client.track("Disabled")).toBe(false);
		await client.flush();
		expect(calls(fetch, "revoke").map(([, init]) => payload(init))).toEqual([
			{ consent: false },
		]);
		expect(calls(fetch, "events")).toHaveLength(0);
	});
	it("cancels an in-flight grant on reset before it can dispatch authenticated events", async () => {
		const { client, fetch } = setup();
		await client.setConsent(true);
		await client.identifyPloyAuth();
		let resolveGrant: ((response: Response) => void) | undefined;
		fetch.mockImplementationOnce(
			() =>
				new Promise<Response>((resolve) => {
					resolveGrant = resolve;
				}),
		);
		client.track("PendingGrant");
		const result = client.flush();
		await Promise.resolve();
		await Promise.resolve();
		await client.resetPloyAuth();
		resolveGrant?.(
			json({
				grant: "g".repeat(43),
				expiresAt: new Date(now + 60000).toISOString(),
			}),
		);
		await result;
		expect(calls(fetch, "events")).toHaveLength(0);
	});
	it("bounds explicit consent requests and token responses without silently enabling identity", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({ timeoutMs: 10 });
		await client.setConsent(true);
		fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
		const identity = client.identifyPloyAuth();
		const failed = expect(identity).rejects.toThrow("timed out");
		await vi.advanceTimersByTimeAsync(11);
		await failed;
		expect(client.track("BlockedAfterFailure")).toBe(false);
		fetch.mockResolvedValueOnce(
			json({
				consentToken: "x".repeat(5000),
				expiresAt: new Date(now + 10000).toISOString(),
			}),
		);
		await expect(client.identifyPloyAuth()).rejects.toThrow("byte limit");
		expect(client.track("StillBlocked")).toBe(false);
	});
	it("rejects non-origin or insecure Auth endpoints", () => {
		expect(() => setup({ authOrigin: "https://app.example/path" })).toThrow(
			"exact HTTPS origin",
		);
		expect(() => setup({ authOrigin: "http://app.example" })).toThrow(
			"exact HTTPS origin",
		);
	});
});

describe("identity lifetime and cancellation", () => {
	it("does not renew expired consent tokens and requires another explicit opt-in", async () => {
		let clock = now;
		const { client, fetch } = setup({ now: () => clock });
		await client.setConsent(true);
		await client.identifyPloyAuth();
		clock += 900001;
		client.track("ExpiredConsent");
		await client.flush();
		expect(calls(fetch, "grant")).toHaveLength(0);
		expect(calls(fetch, "consent")).toHaveLength(1);
		expect(client.track("Blocked")).toBe(false);
	});
	it("revocation during explicit consent prevents a late response from restoring identity", async () => {
		const { client, fetch } = setup();
		await client.setConsent(true);
		let resolveConsent: ((response: Response) => void) | undefined;
		fetch.mockImplementationOnce(
			() =>
				new Promise<Response>((resolve) => {
					resolveConsent = resolve;
				}),
		);
		const identity = client.identifyPloyAuth();
		const cancelled = expect(identity).rejects.toThrow("cancelled");
		await client.setConsent(false);
		resolveConsent?.(
			json({ consentToken, expiresAt: new Date(now + 900000).toISOString() }),
		);
		await cancelled;
		expect(client.track("Disabled")).toBe(false);
		expect(calls(fetch, "events")).toHaveLength(0);
		expect(calls(fetch, "revoke")).toHaveLength(1);
	});
	it("bounds a stalled token body, not just the response headers", async () => {
		vi.useFakeTimers();
		const { client, fetch } = setup({ timeoutMs: 10 });
		await client.setConsent(true);
		fetch.mockResolvedValueOnce(
			new Response(new ReadableStream<Uint8Array>({ start() {} })),
		);
		const identity = client.identifyPloyAuth();
		const failed = expect(identity).rejects.toThrow("timed out");
		await vi.advanceTimersByTimeAsync(11);
		await failed;
		expect(client.track("Blocked")).toBe(false);
	});
});
afterEach(() => vi.unstubAllGlobals());
describe("automatic Ploy Auth journeys", () => {
	it("enables collection and cross-view context only after the live session is verified", async () => {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		vi.stubGlobal("location", new URL("https://app.example/page"));
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const { client, fetch } = setup({ requireExplicitConsent: false });
		expect(client.track("BeforeLogin")).toBe(false);
		const identify = client.identifyPloyAuth();
		expect(seen).not.toHaveBeenCalled();
		expect(client.track("DuringVerification")).toBe(false);
		await identify;
		const contextId = payload(calls(fetch, "consent")[0][1]).anonymousId;
		expect(seen.mock.calls.at(-1)?.[0].detail).toEqual({ id: contextId });
		client.track("SignedIn");
		expect((await client.flush()).sent).toBe(1);
		expect(calls(fetch, "events")).toHaveLength(1);
		await client.resetPloyAuth();
		expect(seen.mock.calls.at(-1)?.[0].detail).toEqual({ id: null });
		seen.mockClear();
		window.dispatchEvent(new Event("ploy:analytics-context-request"));
		expect(seen).not.toHaveBeenCalled();
	});
	it("does not override an explicit opt-out even before the first sign-in", async () => {
		const { client, fetch } = setup({ requireExplicitConsent: false });
		await client.setConsent(false);
		await expect(client.identifyPloyAuth()).rejects.toThrow(
			"collection consent",
		);
		expect(fetch).not.toHaveBeenCalled();
		await client.setConsent(true);
		await expect(client.identifyPloyAuth()).resolves.toBeUndefined();
	});
	it("never publishes a journey or falls back to anonymous delivery when authentication fails", async () => {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const { client, fetch } = setup({ requireExplicitConsent: false });
		fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
		await expect(client.identifyPloyAuth()).rejects.toThrow("401");
		expect(seen).not.toHaveBeenCalled();
		expect(client.track("FailedLogin")).toBe(false);
		expect((await client.flush()).sent).toBe(0);
	});
	it("clears linking when a verified session is rejected during delivery", async () => {
		const window = new EventTarget();
		vi.stubGlobal("window", window);
		const seen = vi.fn();
		window.addEventListener("ploy:analytics-context", seen);
		const { client, fetch } = setup({ requireExplicitConsent: false });
		await client.identifyPloyAuth();
		fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
		client.track("RevokedSession");
		await client.flush();
		expect(seen.mock.calls.at(-1)?.[0].detail).toEqual({ id: null });
		expect(client.track("NoFallback")).toBe(false);
	});
});
describe("application identity through the Ploy Auth adapter", () => {
	it("starts app-asserted journeys on identify without requiring an Auth session", async () => {
		const { client, fetch } = setup({ requireExplicitConsent: false });
		expect(client.identify("app-user")).toBe(true);
		await client.flush();
		expect(calls(fetch, "consent")).toHaveLength(0);
		const genericSubmission = JSON.parse(
			String(
				fetch.mock.calls.find(([url]) =>
					String(url).endsWith("/product-analytics/ingest"),
				)?.[1]?.body,
			),
		) as IngestBatch;
		expect(genericSubmission.events[0].identity?.distinctId).toBe("app-user");
	});
	it("does not mix app-asserted identity rotations into a verified Auth context", async () => {
		const { client, fetch } = setup({ requireExplicitConsent: false });
		await client.identifyPloyAuth();
		const original = payload(calls(fetch, "consent")[0][1]).anonymousId;
		expect(client.identify("app-user-a")).toBe(false);
		expect(client.identify("app-user-b")).toBe(false);
		client.track("VerifiedEvent");
		await client.flush();
		const verifiedEvents = (
			payload(calls(fetch, "events")[0][1]).batch as IngestBatch
		).events;
		expect(verifiedEvents).toHaveLength(1);
		expect(verifiedEvents[0].anonymousId).toBe(original);
	});
	it("preserves explicit-consent configuration and explicit opt-outs for generic identity", async () => {
		const strict = setup();
		expect(strict.client.identify("app-user")).toBe(false);
		const optedOut = setup({ requireExplicitConsent: false });
		await optedOut.client.setConsent(false);
		expect(optedOut.client.identify("app-user")).toBe(false);
	});
});
