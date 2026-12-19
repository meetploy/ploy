/**
 * Name of the non-enumerable facade the handler's wrapper defines on the
 * worker env of a `nextjs.cache: isr` deployment.
 */
export const NEXTJS_CACHE_FACADE_NAME = "__PLOY_NEXT_CACHE";

/**
 * Runtime module behind `env.__PLOY_NEXT_CACHE`: a resource-scoped facade over
 * two private fetchers the wrapper closes over, the broker's `nextjs-cache`
 * routes (through the PloyScopedService loopback, pinned to this deployment)
 * and the deployment itself (through PloyDeploymentService, for background
 * revalidation). Neither fetcher is reachable from the facade.
 *
 * The cache is an optimization, so the facade fails open: every call has its
 * own timeout, and an error, a timeout or a non-JSON answer reads as a miss
 * (`get`), as unknown (`tags.get` → null), or as not done (writes → false).
 * Nothing it does throws.
 */
export const NEXTJS_CACHE_RUNTIME_CODE = `
const __PLOY_NEXT_CACHE_DEFAULT_TIMEOUTS = { read: 750, write: 1500, revalidate: 10000 };

function __ployNextCacheWarn(message, detail) {
	try {
		console.warn("[ploy] Next.js cache: " + message + (detail ? " (" + detail + ")" : ""));
	} catch {}
}

async function __ployNextCacheRace(start, timeoutMs) {
	const controller = new AbortController();
	let timer;
	try {
		const call = Promise.resolve().then(() => start(controller.signal));
		call.catch(() => undefined);
		return await Promise.race([
			call,
			new Promise((resolve) => {
				timer = setTimeout(() => {
					controller.abort();
					resolve({ timedOut: true });
				}, timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function __ployNextCacheCall(service, url, payload, timeoutMs, onError) {
	try {
		const body = JSON.stringify(payload);
		const result = await __ployNextCacheRace(async (signal) => {
			const response = await service.fetch(new Request(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body,
				signal,
			}));
			const text = await response.text();
			try {
				return { json: JSON.parse(text) };
			} catch {
				return { json: null };
			}
		}, timeoutMs);
		if (result && result.timedOut) {
			__ployNextCacheWarn("request timed out, treated as a miss");
			onError();
			return null;
		}
		const json = result ? result.json : null;
		if (!json || typeof json !== "object" || json.success !== true) onError();
		return json && typeof json === "object" ? json : null;
	} catch (error) {
		__ployNextCacheWarn("request failed, treated as a miss", error instanceof Error ? error.message : String(error));
		onError();
		return null;
	}
}

function __ployNextCacheNotify(observe, event) {
	if (typeof observe !== "function") return;
	try {
		observe(event);
	} catch {}
}

export function initializeNextjsCache(cacheService, endpoint, selfService, options = {}) {
	const timeouts = { ...__PLOY_NEXT_CACHE_DEFAULT_TIMEOUTS, ...(options.timeouts || {}) };
	const notify = (event) => __ployNextCacheNotify(options.observe, event);
	const onError = () => notify({ kind: "error" });
	const call = (action, payload, timeoutMs) =>
		cacheService ? __ployNextCacheCall(cacheService, endpoint + action, payload, timeoutMs, onError) : Promise.resolve(null);
	const stored = (result) => {
		if (result && result.success === true && result.stored === false && result.reason) {
			__ployNextCacheWarn(result.degraded ? "write degraded to " + result.degraded : "write not stored", result.reason);
			notify({ kind: "bypass", reason: result.reason });
		}
		return !!(result && result.success === true && result.stored === true);
	};
	const staleBefore = (result) =>
		typeof result.staleBefore === "number" && Number.isFinite(result.staleBefore) ? result.staleBefore : 0;
	const readTags = async (tagList) => {
		if (!Array.isArray(tagList)) return null;
		const result = await call("tags/get", { tags: tagList }, timeouts.read);
		return result && result.success === true && result.tags && typeof result.tags === "object"
			? { tags: result.tags, staleBefore: staleBefore(result) }
			: null;
	};
	const readEntry = async (key, cacheType) => {
		const result = await call("get", { key, cacheType }, timeouts.read);
		if (!result || result.success !== true) return null;
		let entry = null;
		if (typeof result.value === "string") {
			try {
				entry = JSON.parse(result.value);
			} catch {}
		}
		return { entry, staleBefore: staleBefore(result) };
	};

	const tags = Object.freeze({
		async get(tagList) {
			if (Array.isArray(tagList) && tagList.length === 0) return {};
			const result = await readTags(tagList);
			return result ? result.tags : null;
		},
		// Records plus the project's staleBefore marker (ms, 0 if none): any
		// entry with lastModified < staleBefore is stale. Null on failure.
		read: readTags,
		// True once the tags are revalidated, including when the broker could
		// not store them and marked the whole project stale instead.
		async revalidate(tagList) {
			if (!Array.isArray(tagList) || tagList.length === 0) return false;
			const result = await call("tags/revalidate", { tags: tagList }, timeouts.write);
			return stored(result) || !!(result && result.success === true && result.degraded === "project-stale");
		},
	});

	const facade = {
		async get(key, cacheType = "cache") {
			const result = await readEntry(key, cacheType);
			return result ? result.entry : null;
		},
		// { entry, staleBefore } even on a miss (entry null), so a build-time
		// seed can be checked against the marker too. Null on failure.
		async read(key, cacheType = "cache") {
			return await readEntry(key, cacheType);
		},
		async set(key, value, setOptions = {}) {
			let serialized;
			try {
				serialized = JSON.stringify(value);
			} catch (error) {
				__ployNextCacheWarn("value is not serializable", error instanceof Error ? error.message : String(error));
				return false;
			}
			if (typeof serialized !== "string") return false;
			return stored(await call("set", {
				key,
				cacheType: setOptions.cacheType || "cache",
				value: serialized,
				revalidate: setOptions.revalidate,
			}, timeouts.write));
		},
		async delete(key, cacheType = "cache") {
			const result = await call("delete", { key, cacheType }, timeouts.write);
			return !!(result && result.success === true);
		},
		tags,
		async lock(url) {
			const result = await call("lock", { url }, timeouts.write);
			return !!(result && result.success === true && result.acquired === true);
		},
		// A HEAD request to this same deployment, e.g. a background ISR
		// revalidation. The target is pinned by the platform; only the path
		// and headers are the caller's. Resolves to the response, or null.
		async revalidate(path, headers) {
			if (!selfService || typeof path !== "string" || !path.startsWith("/")) return null;
			try {
				const url = new URL(path, "http://self.invalid");
				if (url.origin !== "http://self.invalid") return null;
				const requestHeaders = new Headers(headers || {});
				const result = await __ployNextCacheRace(
					(signal) => selfService.fetch(new Request(url.toString(), { method: "HEAD", headers: requestHeaders, signal })),
					timeouts.revalidate,
				);
				if (!result || result.timedOut) {
					__ployNextCacheWarn("revalidation timed out", url.pathname);
					return null;
				}
				return result;
			} catch (error) {
				__ployNextCacheWarn("revalidation failed", error instanceof Error ? error.message : String(error));
				return null;
			}
		},
	};
	// Lets Ploy's OpenNext overrides tell the wrapper what they served, for
	// the x-ploy-cache and age headers. It only labels this request's own
	// response, so it grants nothing in customer hands.
	Object.defineProperty(facade, "report", {
		value(event) {
			if (!event || typeof event !== "object") return;
			if (event.kind === "bypass") {
				notify({ kind: "bypass" });
			} else if (event.kind === "entry" && Number.isFinite(event.lastModified)) {
				notify({ kind: "entry", lastModified: event.lastModified });
			}
		},
		enumerable: false,
	});
	return Object.freeze(facade);
}

// What the cache did for one request, as observed through the facade.
export function createNextjsCacheObserver() {
	const state = { bypass: false, lastModified: undefined };
	return {
		state,
		observe(event) {
			if (event.kind === "error" || event.kind === "bypass") state.bypass = true;
			else if (event.kind === "entry") state.lastModified = event.lastModified;
		},
	};
}

// env.WORKER_SELF_REFERENCE for Pages Router res.revalidate, which OpenNext
// rewrites into WORKER_SELF_REFERENCE.fetch(url, { method: "HEAD", headers }).
// Only a HEAD carrying x-prerender-revalidate passes; the URL's host is
// ignored because the facade always targets this same deployment. Errors
// become a 500 response, so res.revalidate rejects normally.
export function createWorkerSelfReference(facade) {
	return Object.freeze({
		async fetch(input, init) {
			try {
				const request = new Request(input, init);
				if (request.method !== "HEAD" || !request.headers.get("x-prerender-revalidate")) {
					return new Response("Only revalidation requests are allowed", { status: 403 });
				}
				const url = new URL(request.url);
				const response = await facade.revalidate(url.pathname + url.search, request.headers);
				return response || new Response("Revalidation failed", { status: 500 });
			} catch {
				return new Response("Revalidation failed", { status: 500 });
			}
		},
	});
}

const __PLOY_NEXT_CACHE_STATES = { HIT: "hit", STALE: "stale", MISS: "miss", REVALIDATED: "miss" };

function __ployNextCacheBypassed(request) {
	if (request.method !== "GET" && request.method !== "HEAD") return true;
	if (request.headers.get("x-prerender-revalidate")) return true;
	const cookie = request.headers.get("cookie") || "";
	return cookie.includes("__prerender_bypass") || cookie.includes("__next_preview_data");
}

// Adds x-ploy-cache: hit|stale|miss|bypass (and age on hits and stale
// answers) to a response of an isr deployment. Unsafe methods, draft mode,
// revalidation renders and any cache failure or rejected write answer
// bypass; otherwise a response the cache never saw (an asset, a dynamic
// route) is returned unchanged.
export function applyNextjsCacheHeaders(response, request, observer) {
	try {
		if (!response || response.status === 101 || response.webSocket) return response;
		const reported = __PLOY_NEXT_CACHE_STATES[
			(response.headers.get("x-opennext-cache") || response.headers.get("x-nextjs-cache") || "").toUpperCase()
		];
		const state = __ployNextCacheBypassed(request) || observer.state.bypass ? "bypass" : reported;
		if (!state && !response.headers.has("x-ploy-cache")) return response;
		const headers = new Headers(response.headers);
		// Only the platform labels a response; the app's own value is dropped.
		headers.delete("x-ploy-cache");
		if (!state) {
			return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
		}
		headers.set("x-ploy-cache", state);
		const lastModified = observer.state.lastModified;
		if ((state === "hit" || state === "stale") && typeof lastModified === "number") {
			headers.set("age", String(Math.max(0, Math.floor((Date.now() - lastModified) / 1000))));
		}
		return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
	} catch {
		return response;
	}
}
`;
