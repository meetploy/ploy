import posthog from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import {
	cleanAnalyticsEvent,
	keepStoredAddressesClean,
} from "@meetploy/shared/analytics-address";

const MARKER = "made-up-marker";

const browser = vi.hoisted(() => {
	const marker = "made-up-marker";
	const href = `https://app.example.test/join/${marker}?token=${marker}&utm_source=news&gclid=G1#${marker}`;

	const createStorage = () => {
		const items = new Map<string, string>();
		return {
			items,
			getItem: (name: string) => items.get(name) ?? null,
			setItem: (name: string, value: string) => items.set(name, value),
			removeItem: (name: string) => items.delete(name),
		};
	};

	/** posthog-js parses addresses with an anchor element. */
	const createAnchor = () => {
		let url = new URL(href);
		return {
			get href() {
				return url.href;
			},
			set href(address: string) {
				url = new URL(address, href);
			},
			get host() {
				return url.host;
			},
			get pathname() {
				return url.pathname;
			},
		};
	};

	const cookies = new Map<string, string>();
	const requests: { url: string; body: string }[] = [];
	const location = new URL(href);
	const document = {
		referrer: `https://search.example.test/find?q=${marker}`,
		URL: href,
		location,
		title: "Join",
		documentElement: { scrollTop: 0, scrollHeight: 0, clientHeight: 0 },
		readyState: "complete",
		addEventListener: () => undefined,
		querySelectorAll: () => [],
		createElement: createAnchor,
		get cookie() {
			return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
		},
		set cookie(cookie: string) {
			const [name = "", value = ""] = (cookie.split(";")[0] ?? "").split("=");
			cookies.set(name, value);
		},
	};
	const globals = {
		location,
		document,
		navigator: { userAgent: "Mozilla/5.0 Chrome/140.0.0.0", language: "en" },
		localStorage: createStorage(),
		sessionStorage: createStorage(),
		screen: { width: 1200, height: 800 },
		innerWidth: 1200,
		innerHeight: 800,
		addEventListener: () => undefined,
		fetch: (url: string, init?: { body?: string }) => {
			requests.push({ url: String(url), body: init?.body ?? "" });
			return Promise.resolve(new Response("{}", { status: 200 }));
		},
	};
	for (const [name, value] of Object.entries({
		...globals,
		window: globals,
		self: globals,
	})) {
		Object.defineProperty(globalThis, name, {
			value,
			configurable: true,
			writable: true,
		});
	}
	return { ...globals, cookies, requests };
});

function decodeBody(body: string): string {
	const encoded = new URLSearchParams(body).get("data");
	return encoded ? Buffer.from(encoded, "base64").toString("utf8") : body;
}

function storedText(): string {
	return decodeURIComponent(
		JSON.stringify([
			...browser.localStorage.items,
			...browser.sessionStorage.items,
			...browser.cookies,
		]),
	);
}

function sentTo(path: string): string[] {
	return browser.requests
		.filter((request) => request.url.includes(path))
		.map((request) => decodeBody(request.body));
}

function expectNoMarker(): void {
	expect(storedText()).not.toContain(MARKER);
	for (const { url, body } of browser.requests) {
		expect(url).not.toContain(MARKER);
		expect(decodeBody(body)).not.toContain(MARKER);
	}
}

describe("the installed posthog-js with the address options", () => {
	it("sends and stores no address parameters", async () => {
		const key = "phc_example";
		const name = `ph_${key}_posthog`;
		// What an earlier version of the page left behind.
		browser.localStorage.setItem(
			name,
			JSON.stringify({
				distinct_id: "d1",
				$initial_person_info: {
					r: "$direct",
					u: `https://app.example.test/reset-password?token=${MARKER}&utm_campaign=spring`,
				},
			}),
		);

		posthog.init(key, {
			api_host: "https://events.example.test",
			capture_pageview: false,
			request_batching: false,
			disable_compression: true,
			disable_external_dependency_loading: true,
			before_send: cleanAnalyticsEvent,
			loaded: keepStoredAddressesClean,
		});
		expectNoMarker();

		posthog.capture("$pageview");
		posthog.identify("user-1", { email: "a@example.test" });
		await vi.waitFor(() => {
			expect(sentTo("/flags").join()).toContain("$initial_current_url");
		});

		expect(sentTo("/flags").join()).toContain(
			"https://app.example.test/reset-password?utm_campaign=spring",
		);

		// PostHog sends the first campaign once, with the first identification.
		expect(sentTo("/e/").join()).toContain('"$initial_utm_campaign":"spring"');

		// After a reset the library reads the page address again.
		posthog.reset();
		posthog.capture("$pageview");
		expectNoMarker();
		browser.requests.length = 0;
		posthog.identify("user-2", { email: "b@example.test" });
		await vi.waitFor(() => {
			expect(sentTo("/flags")).not.toHaveLength(0);
		});

		const [flags] = sentTo("/flags").slice(-1);
		expect(JSON.parse(flags ?? "")).toMatchObject({
			person_properties: {
				$initial_current_url:
					"https://app.example.test/join/redacted?utm_source=news&gclid=G1",
				$initial_pathname: "/join/redacted",
				$initial_referrer: "https://search.example.test/find",
				$initial_utm_source: "news",
				$initial_gclid: "G1",
				email: "b@example.test",
			},
		});

		const identified = sentTo("/e/").join();
		expect(identified).toContain("$identify");
		expect(identified).toContain('"$session_entry_utm_source":"news"');
		expectNoMarker();
	});
});
