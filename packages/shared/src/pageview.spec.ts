import { describe, expect, it } from "vitest";

import { isPageviewRequest, type PageviewRequest } from "./pageview.js";

const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

function navigation(
	overrides: Partial<PageviewRequest> = {},
	headers: Record<string, string> = {},
): PageviewRequest {
	return {
		method: "GET",
		statusCode: 200,
		responseContentType: "text/html",
		headers: {
			"user-agent": CHROME,
			"accept-language": "en-US,en;q=0.9",
			"sec-fetch-dest": "document",
			"sec-fetch-mode": "navigate",
			...headers,
		},
		...overrides,
	};
}

describe("isPageviewRequest", () => {
	it("counts a browser document navigation", () => {
		expect(isPageviewRequest(navigation())).toBe(true);
	});

	it("counts browsers without fetch metadata by the HTML response", () => {
		const request = navigation();
		delete request.headers?.["sec-fetch-dest"];
		delete request.headers?.["sec-fetch-mode"];
		expect(isPageviewRequest(request)).toBe(true);
	});

	it("counts Next.js client-side navigations but not their prefetches", () => {
		const rsc = {
			rsc: "1",
			"sec-fetch-dest": "empty",
			"sec-fetch-mode": "cors",
		};
		expect(
			isPageviewRequest(
				navigation({ responseContentType: "text/x-component" }, rsc),
			),
		).toBe(true);
		expect(
			isPageviewRequest(
				navigation(
					{ responseContentType: "text/x-component" },
					{ ...rsc, "next-router-prefetch": "1" },
				),
			),
		).toBe(false);
	});

	it.each([
		["asset", navigation({ responseContentType: "application/javascript" })],
		[
			"fetch of an HTML fragment",
			navigation({}, { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }),
		],
		["iframe", navigation({}, { "sec-fetch-dest": "iframe" })],
		["POST", navigation({ method: "POST" })],
		["HEAD", navigation({ method: "HEAD" })],
		["redirect", navigation({ statusCode: 301 })],
		["not found", navigation({ statusCode: 404 })],
		["server error", navigation({ statusCode: 500 })],
		["speculative prefetch", navigation({}, { "sec-purpose": "prefetch" })],
		["prerender", navigation({}, { "sec-purpose": "prefetch;prerender" })],
		["Firefox prefetch", navigation({}, { "x-moz": "prefetch" })],
		["link preview", navigation({}, { "x-purpose": "preview" })],
		[
			"crawler",
			navigation(
				{},
				{
					"user-agent":
						"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
				},
			),
		],
		[
			"headless browser",
			navigation(
				{},
				{ "user-agent": CHROME.replace("Chrome/", "HeadlessChrome/") },
			),
		],
		["HTTP client", navigation({}, { "user-agent": "curl/8.5.0" })],
		["missing Accept-Language", navigation({}, { "accept-language": "" })],
		["service-binding call or job", navigation({ internal: true })],
	])("does not count a %s", (_, request) => {
		expect(isPageviewRequest(request)).toBe(false);
	});

	it("reads headers case-insensitively", () => {
		expect(
			isPageviewRequest({
				method: "GET",
				statusCode: 200,
				responseContentType: "text/html; charset=utf-8",
				headers: {
					"User-Agent": CHROME,
					"Accept-Language": "de",
					"Sec-Fetch-Dest": "Document",
				},
			}),
		).toBe(true);
	});
});
