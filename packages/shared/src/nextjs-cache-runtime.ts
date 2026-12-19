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

async function __ployNextCacheCall(service, url, payload, timeoutMs) {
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
			return null;
		}
		const json = result ? result.json : null;
		return json && typeof json === "object" ? json : null;
	} catch (error) {
		__ployNextCacheWarn("request failed, treated as a miss", error instanceof Error ? error.message : String(error));
		return null;
	}
}

export function initializeNextjsCache(cacheService, endpoint, selfService, options = {}) {
	const timeouts = { ...__PLOY_NEXT_CACHE_DEFAULT_TIMEOUTS, ...(options.timeouts || {}) };
	const call = (action, payload, timeoutMs) =>
		cacheService ? __ployNextCacheCall(cacheService, endpoint + action, payload, timeoutMs) : Promise.resolve(null);
	const stored = (result) => {
		if (result && result.success === true && result.stored === false && result.reason) {
			__ployNextCacheWarn("write not stored", result.reason);
		}
		return !!(result && result.success === true && result.stored === true);
	};

	const tags = Object.freeze({
		async get(tagList) {
			if (!Array.isArray(tagList)) return null;
			if (tagList.length === 0) return {};
			const result = await call("tags/get", { tags: tagList }, timeouts.read);
			return result && result.success === true && result.tags && typeof result.tags === "object"
				? result.tags
				: null;
		},
		async revalidate(tagList) {
			if (!Array.isArray(tagList) || tagList.length === 0) return false;
			return stored(await call("tags/revalidate", { tags: tagList }, timeouts.write));
		},
	});

	return Object.freeze({
		async get(key, cacheType = "cache") {
			const result = await call("get", { key, cacheType }, timeouts.read);
			if (!result || result.success !== true || typeof result.value !== "string") return null;
			try {
				return JSON.parse(result.value);
			} catch {
				return null;
			}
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
	});
}
`;
