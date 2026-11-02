import { isBrowserUserAgent } from "./user-agent.js";

export interface PageviewRequest {
	method: string;
	statusCode?: number;
	responseContentType?: string;
	headers?: Record<string, string>;
	/** Service-binding calls and background jobs are never pageviews. */
	internal?: boolean;
}

function header(headers: Record<string, string>, name: string) {
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === name) {
			return value.toLowerCase();
		}
	}
	return undefined;
}

const PREFETCH_PURPOSE = /prefetch|prerender|preview|instant/;

function isPrefetch(headers: Record<string, string>): boolean {
	return (
		["sec-purpose", "purpose", "x-purpose", "x-moz"].some((name) =>
			PREFETCH_PURPOSE.test(header(headers, name) ?? ""),
		) ||
		header(headers, "next-router-prefetch") !== undefined ||
		header(headers, "next-router-segment-prefetch") !== undefined
	);
}

/**
 * Whether a request is a page a human viewed, judged from request metadata
 * alone, without a client script or cookie. A pageview is:
 *
 * - a successful GET from a browser user agent that is not a known bot and
 *   sends `Accept-Language` (headless clients and scripts usually do not),
 * - not a prefetch or prerender,
 * - an HTML document navigation (`Sec-Fetch-Dest: document`, `Sec-Fetch-Mode:
 *   navigate` where the browser sends fetch metadata), or a Next.js
 *   client-side navigation (`RSC: 1`).
 *
 * Everything else (assets, API calls, prefetches, crawlers, HTTP clients,
 * service calls and jobs) is traffic, not a pageview.
 */
export function isPageviewRequest(request: PageviewRequest): boolean {
	const headers = request.headers ?? {};
	if (
		request.internal ||
		request.method.toUpperCase() !== "GET" ||
		!request.statusCode ||
		request.statusCode < 200 ||
		request.statusCode > 299 ||
		!isBrowserUserAgent(header(headers, "user-agent")) ||
		!header(headers, "accept-language") ||
		isPrefetch(headers)
	) {
		return false;
	}

	if (header(headers, "rsc") === "1") {
		return true;
	}

	if (!(request.responseContentType ?? "").includes("text/html")) {
		return false;
	}

	// Browsers that send no fetch metadata fall back to the HTML response.
	const dest = header(headers, "sec-fetch-dest");
	const mode = header(headers, "sec-fetch-mode");
	return (
		(dest === undefined || dest === "document") &&
		(mode === undefined || mode === "navigate")
	);
}
