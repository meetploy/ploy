// Exercises the platform plumbing behind `nextjs.cache: isr` without Next.js:
// the cache facade the handler defines on env, and background revalidation
// through `ctx.waitUntil` and the deployment's private self-binding. The e2e
// test marks this deployment's manifest as `isr` before uploading it.

interface NextCacheFacade {
	get: (key: string) => Promise<unknown>;
	set: (
		key: string,
		value: unknown,
		options?: { revalidate?: number | false },
	) => Promise<boolean>;
	delete: (key: string) => Promise<boolean>;
	tags: {
		get: (tags: string[]) => Promise<Record<string, unknown> | null>;
		revalidate: (tags: string[]) => Promise<boolean>;
	};
	lock: (url: string) => Promise<boolean>;
	revalidate: (
		path: string,
		headers?: Record<string, string>,
	) => Promise<Response | null>;
}

// A background render waits for the test to release it, so the test can
// prove the request answered before the render finished without timing it.
// The wait stays under the facade's 10 s revalidate timeout.
const RELEASE_WAIT_MS = 8000;
const RELEASE_POLL_MS = 100;

function nextCache(env: PloyEnv): NextCacheFacade | undefined {
	return (env as unknown as { __PLOY_NEXT_CACHE?: NextCacheFacade })
		.__PLOY_NEXT_CACHE;
}

function releaseKey(key: string): string {
	return `release:${key}`;
}

async function waitForRelease(
	cache: NextCacheFacade,
	key: string,
): Promise<boolean> {
	const deadline = Date.now() + RELEASE_WAIT_MS;
	while (Date.now() < deadline) {
		if (await cache.get(releaseKey(key))) {
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, RELEASE_POLL_MS));
	}
	return false;
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const cache = nextCache(env);

		if (url.pathname === "/env") {
			const descriptor = Object.getOwnPropertyDescriptor(
				env,
				"__PLOY_NEXT_CACHE",
			);
			return Response.json({
				keys: Object.keys(env),
				hasCache: cache !== undefined,
				enumerable: descriptor?.enumerable ?? null,
			});
		}
		if (!cache) {
			return new Response("No Next.js cache", { status: 501 });
		}

		// Reached only through the self-binding, as a background render.
		if (url.pathname === "/regenerate") {
			if (request.method !== "HEAD") {
				return new Response("HEAD only", { status: 405 });
			}
			const key = url.searchParams.get("key") ?? "/page";
			if (!(await waitForRelease(cache, key))) {
				return new Response(null, { headers: { "x-nextjs-cache": "MISS" } });
			}
			const stored = await cache.set(
				key,
				{
					renderedAt: Date.now(),
					source: request.headers.get("x-isr-source"),
				},
				{ revalidate: 60 },
			);
			return new Response(null, {
				headers: { "x-nextjs-cache": stored ? "REVALIDATED" : "MISS" },
			});
		}

		// Serves the cached entry, or answers at once and regenerates it in
		// the background, like OpenNext's stale-while-revalidate path.
		if (url.pathname === "/page") {
			const key = url.searchParams.get("key") ?? "/page";
			const entry = await cache.get(key);
			if (entry) {
				return Response.json({ state: "HIT", entry });
			}
			ctx.waitUntil(
				cache.revalidate(`/regenerate?key=${encodeURIComponent(key)}`, {
					"x-isr-source": "background",
				}),
			);
			return Response.json({ state: "MISS" });
		}

		// Lets a parked background render finish.
		if (url.pathname === "/release") {
			const key = url.searchParams.get("key") ?? "/page";
			return Response.json({
				released: await cache.set(releaseKey(key), { released: true }),
			});
		}

		if (url.pathname === "/tags") {
			const tag = url.searchParams.get("tag") ?? "models";
			const revalidated = await cache.tags.revalidate([tag]);
			return Response.json({
				revalidated,
				tags: await cache.tags.get([tag]),
			});
		}

		if (url.pathname === "/lock") {
			const target = url.searchParams.get("url") ?? "/page";
			return Response.json({
				first: await cache.lock(target),
				second: await cache.lock(target),
			});
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies Ploy;
