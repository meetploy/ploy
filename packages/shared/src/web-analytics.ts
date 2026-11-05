/**
 * Browser web analytics shared between the edge handler, the trusted ingestion
 * service, the API and the dashboard. Web analytics counts cookieless browser
 * pageview beacons; it is separate from Traffic, which counts every request.
 */

export const WEB_ANALYTICS_PREFIX = "/_ploy/insights/";
export const WEB_ANALYTICS_SCRIPT_PATH = "/_ploy/insights/script.js";
export const WEB_ANALYTICS_EVENT_PATH = "/_ploy/insights/event";
/** Largest accepted beacon body. A pageview needs well under 1 KiB. */
export const WEB_ANALYTICS_MAX_BODY_BYTES = 2048;
/** Idle time after which the next pageview starts a new session. */
export const WEB_ANALYTICS_SESSION_IDLE_MS = 30 * 60 * 1000;

const SITE_TOKEN_PATTERN = /^wa_[A-Za-z0-9_-]{32}$/;

export function isWebAnalyticsSiteToken(value: unknown): value is string {
	return typeof value === "string" && SITE_TOKEN_PATTERN.test(value);
}

/** The manual tag for sites whose Content-Security-Policy blocks injection. */
export function webAnalyticsSnippet(siteToken: string): string {
	if (!isWebAnalyticsSiteToken(siteToken)) {
		throw new Error("Invalid web analytics site token");
	}
	return `<script defer src="${WEB_ANALYTICS_SCRIPT_PATH}" data-ploy-site="${siteToken}"></script>`;
}

export interface WebAnalyticsBeacon {
	v: 1;
	site: string;
	id: string;
	path: string;
	ref?: string;
	nav: "load" | "spa" | "bfcache" | "context";
	contextId?: string;
}

function parseCsp(policy: string): Map<string, string[]> {
	const directives = new Map<string, string[]>();
	for (const directive of policy.split(";")) {
		const [name, ...sources] = directive.trim().split(/\s+/);
		const key = name?.toLowerCase();
		// The first occurrence of a directive wins; later duplicates are ignored.
		if (key && !directives.has(key)) {
			directives.set(
				key,
				sources.map((source) => source.toLowerCase()),
			);
		}
	}
	return directives;
}

function allowsSameOrigin(
	sources: string[] | undefined,
	origin: URL,
	script: boolean,
): boolean {
	if (!sources) {
		return true;
	}
	if (script && sources.includes("'strict-dynamic'")) {
		// Host and 'self' allowlists are ignored for parser-inserted scripts.
		return false;
	}
	return sources.some(
		(source) =>
			source === "'self'" ||
			source === "*" ||
			source === origin.protocol ||
			source === origin.origin ||
			source === `${origin.origin}/` ||
			source === origin.host,
	);
}

/**
 * Whether every policy lets a same-origin `<script src>` load and `fetch` to
 * the same origin. Policies are never modified; a page that does not allow
 * this is left untouched and needs the manual snippet (with its own nonce).
 */
export function cspAllowsWebAnalytics(
	policies: readonly string[],
	origin: string,
): boolean {
	let parsedOrigin: URL;
	try {
		parsedOrigin = new URL(origin);
	} catch {
		return false;
	}
	for (const header of policies) {
		for (const policy of header.split(",")) {
			if (!policy.trim()) {
				continue;
			}
			const directives = parseCsp(policy);
			const script =
				directives.get("script-src-elem") ??
				directives.get("script-src") ??
				directives.get("default-src");
			const connect =
				directives.get("connect-src") ?? directives.get("default-src");
			if (
				!allowsSameOrigin(script, parsedOrigin, true) ||
				!allowsSameOrigin(connect, parsedOrigin, false)
			) {
				return false;
			}
		}
	}
	return true;
}

/** Minimal browser surface the tracker touches; injectable for tests. */
export interface WebAnalyticsTrackerWindow {
	__ployInsights?: boolean;
	document: {
		currentScript: { getAttribute: (name: string) => string | null } | null;
		querySelector: (
			selector: string,
		) => { getAttribute: (name: string) => string | null } | null;
		referrer: string;
		visibilityState: string;
		prerendering?: boolean;
		addEventListener: (type: string, listener: () => void) => void;
		removeEventListener: (type: string, listener: () => void) => void;
	};
	location: { pathname: string; hostname: string; protocol: string };
	navigator: {
		webdriver?: boolean;
		globalPrivacyControl?: boolean;
		doNotTrack?: string | null;
		sendBeacon?: (url: string, data: string) => boolean;
	};
	history: Record<string, unknown>;
	crypto: { randomUUID: () => string };
	fetch?: (
		url: string,
		init: Record<string, unknown>,
	) => Promise<{ status: number }>;
	setTimeout: (callback: () => void, ms: number) => unknown;
	addEventListener: (
		type: string,
		listener: (event: { persisted?: boolean; detail?: unknown }) => void,
	) => void;
	dispatchEvent?: (event: Event) => boolean;
	URL: new (url: string) => { hostname: string; protocol: string };
}

/**
 * The tracker served at `/_ploy/insights/script.js`. It must stay
 * self-contained: it is serialized with `Function.prototype.toString`.
 *
 * No cookies, storage, fingerprinting or persistent identifiers: each beacon
 * carries a random event id (reused only for its own retries), the pathname
 * and the referrer host. Visitors and sessions are derived on the server.
 */
export function webAnalyticsTracker(w: WebAnalyticsTrackerWindow): void {
	const d = w.document;
	if (w.__ployInsights || !/^https?:$/.test(w.location.protocol)) {
		return;
	}
	const tag =
		d.currentScript ?? d.querySelector("script[data-ploy-site]") ?? null;
	const site = tag?.getAttribute("data-ploy-site") ?? "";
	// Automation and visitors who ask not to be tracked send nothing.
	if (
		!/^wa_[A-Za-z0-9_-]{32}$/.test(site) ||
		w.navigator.webdriver ||
		w.navigator.globalPrivacyControl === true ||
		w.navigator.doNotTrack === "1"
	) {
		return;
	}
	w.__ployInsights = true;
	const endpoint = "/_ploy/insights/event";
	let lastPath: string | null = null;
	let contextId: string | undefined;
	let currentId: string | undefined;
	let currentAccepted = false;
	let waiting = false;
	let queued: "load" | "spa" | "bfcache" | null = null;

	const deliver = (
		body: string,
		attempt: number,
		expectedContext = contextId,
		accepted?: () => void,
	): void => {
		if (
			w.navigator.globalPrivacyControl === true ||
			w.navigator.doNotTrack === "1" ||
			(expectedContext !== undefined && expectedContext !== contextId)
		) {
			return;
		}
		const retry = () => {
			if (attempt < 2) {
				w.setTimeout(
					() => deliver(body, attempt + 1, expectedContext, accepted),
					1000 * 2 ** attempt,
				);
			}
		};
		if (w.fetch) {
			w.fetch(endpoint, {
				method: "POST",
				body,
				keepalive: true,
				credentials: "omit",
				cache: "no-store",
				headers: { "Content-Type": "text/plain" },
			}).then((response) => {
				if (response.status === 429 || response.status >= 500) {
					retry();
				} else if (response.status >= 200 && response.status < 300) {
					accepted?.();
				}
			}, retry);
		} else {
			w.navigator.sendBeacon?.(endpoint, body);
		}
	};

	const linkCurrentPage = (): void => {
		if (
			!contextId ||
			!currentId ||
			!currentAccepted ||
			lastPath !== w.location.pathname
		) {
			return;
		}
		deliver(
			JSON.stringify({
				v: 1,
				site,
				id: currentId,
				path: w.location.pathname,
				nav: "context",
				contextId,
			}),
			0,
		);
	};
	w.addEventListener("ploy:analytics-context", (event) => {
		if (
			w.navigator.globalPrivacyControl === true ||
			w.navigator.doNotTrack === "1"
		) {
			contextId = undefined;
			return;
		}
		const detail = event.detail;
		const id =
			typeof detail === "object" && detail !== null && "id" in detail
				? detail.id
				: undefined;
		contextId =
			typeof id === "string" &&
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
				? id
				: undefined;
		linkCurrentPage();
	});
	w.dispatchEvent?.(new Event("ploy:analytics-context-request"));

	const send = (nav: "load" | "spa" | "bfcache"): void => {
		if (
			w.navigator.globalPrivacyControl === true ||
			w.navigator.doNotTrack === "1"
		) {
			return;
		}
		const path = w.location.pathname;
		if (nav !== "bfcache" && path === lastPath) {
			return;
		}
		lastPath = path;
		let ref: string | undefined;
		if (nav !== "spa" && d.referrer) {
			try {
				const parsed = new w.URL(d.referrer);
				if (
					/^https?:$/.test(parsed.protocol) &&
					parsed.hostname !== w.location.hostname
				) {
					ref = parsed.hostname;
				}
			} catch {
				ref = undefined;
			}
		}
		const id = w.crypto.randomUUID();
		currentId = id;
		currentAccepted = false;
		const sentContext = contextId;
		deliver(
			JSON.stringify({
				v: 1,
				site,
				id: currentId,
				...(contextId ? { contextId } : {}),
				path,
				ref,
				nav,
			}),
			0,
			sentContext,
			() => {
				if (currentId !== id) {
					return;
				}
				currentAccepted = true;
				if (sentContext === undefined) {
					linkCurrentPage();
				}
			},
		);
	};

	const visible = () => !d.prerendering && d.visibilityState === "visible";
	const onVisible = () => {
		if (!visible()) {
			return;
		}
		d.removeEventListener("visibilitychange", onVisible);
		d.removeEventListener("prerenderingchange", onVisible);
		waiting = false;
		const nav = queued;
		queued = null;
		if (nav) {
			send(nav);
		}
	};
	// Prerendered and background-opened pages count once they are first shown.
	const track = (nav: "load" | "spa" | "bfcache"): void => {
		if (visible()) {
			send(nav);
			return;
		}
		queued = queued === "load" ? "load" : nav;
		if (!waiting) {
			waiting = true;
			d.addEventListener("visibilitychange", onVisible);
			d.addEventListener("prerenderingchange", onVisible);
		}
	};

	for (const method of ["pushState", "replaceState"]) {
		const original = w.history[method];
		if (typeof original === "function") {
			w.history[method] = function (this: unknown, ...args: unknown[]) {
				const result: unknown = original.apply(this, args);
				w.setTimeout(() => track("spa"), 0);
				return result;
			};
		}
	}
	w.addEventListener("popstate", () => {
		w.setTimeout(() => track("spa"), 0);
	});
	w.addEventListener("pageshow", (event) => {
		if (event.persisted) {
			track("bfcache");
		}
	});
	track("load");
}

/** Response body of `/_ploy/insights/script.js`. */
export const WEB_ANALYTICS_SCRIPT = `"use strict";(${webAnalyticsTracker.toString()})(window);\n`;
