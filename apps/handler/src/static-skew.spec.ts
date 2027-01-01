import { describe, expect, it, vi } from "vitest";

import handler from "./serve.js";

const chunk = "/assets/settings-BxT3nq9a.js";
const css = "/static/styles.0123456789abcdef.css";
const script = `import("${chunk}")`;
const lazy = "export default 'v1';";
let sequence = 0;

function site(read?: (path: string) => Response | undefined) {
	const projectId = `static-skew-${++sequence}`;
	const objects = new Map<string, string>();
	function deploy(id: string, files: Record<string, string>) {
		const prefix = `/ploy/sites/${projectId}/${id}/`;
		objects.set(
			`${prefix}ploy-manifest.json`,
			JSON.stringify({ version: 1, assets: { index: "ploy-assets.json" } }),
		);
		objects.set(
			`${prefix}ploy-assets.json`,
			JSON.stringify({ version: 1, paths: Object.keys(files) }),
		);
		for (const [path, content] of Object.entries(files)) {
			objects.set(`${prefix}assets${path}`, content);
		}
		return prefix;
	}
	const old = deploy("old", {
		"/index.html": "<script type=module src=/main.js></script>",
		"/main.js": script,
		[chunk]: lazy,
		[css]: "body {}",
		"/assets/version-12345678.html": "old document",
		"/assets/current-12345678.js": "stale",
		"/assets/unhashed.js": "old",
	});
	const current = deploy("current", {
		"/index.html": "new page",
		"/main.js": "new script",
		"/assets/current-12345678.js": "current",
	});
	const s3 = vi.fn(async (url: string) => {
		const path = new URL(url).pathname;
		const override = read?.(path);
		if (override) {
			return override;
		}
		const body = objects.get(path);
		return body === undefined
			? new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 })
			: new Response(body);
	});
	const manifests = new Map<string, unknown>();
	const fallback = { deploymentId: "old", expiresAt: Date.now() + 60_000 };
	const deployment = {
		projectId,
		projectKind: "static",
		deploymentKind: "static",
		organizationId: "org",
		deploymentId: "current",
		staticAssetFallback: fallback,
	};
	const get = vi.fn(() => ({
		getEntrypoint: () => ({ fetch: async () => new Response("worker") }),
	}));
	const env = {
		loader: { get },
		memoryCache: {
			async read(key: string, load: () => Promise<{ value: unknown }>) {
				if (key.startsWith("deployment-access:")) {
					return { id: "member", email: "member@example.com" };
				}
				if (key.startsWith("deployment:")) {
					return { deployment };
				}
				if (!manifests.has(key)) {
					manifests.set(key, (await load()).value);
				}
				return manifests.get(key);
			},
		},
		s3: { fetch: s3 },
		S3_BUCKET: "ploy",
		S3_ENDPOINT: "http://s3.local",
		S3_REGION: "us-east-1",
		S3_ACCESS_KEY_ID: "key",
		S3_SECRET_ACCESS_KEY: "secret",
	};
	const request = (path: string, init?: RequestInit) =>
		handler.fetch(
			new Request(`https://${projectId}.example${path}`, init),
			env as never,
			{} as never,
		);
	return { request, deployment, fallback, old, current, objects, s3, get };
}

describe("automatic skew protection for static sites", () => {
	it("loads the previous page's lazy import after a deploy without rewriting bytes or pinning new navigations", async () => {
		const { request, deployment, fallback, s3 } = site();
		deployment.deploymentId = "old";
		expect(await (await request("/")).text()).toContain("src=/main.js");
		expect(await (await request("/main.js")).text()).toBe(script);
		deployment.deploymentId = "current";
		expect(await (await request("/")).text()).toBe("new page");
		expect(await (await request("/main.js")).text()).toBe("new script");
		const response = await request(chunk);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await response.text()).toBe(lazy);
		const etag = response.headers.get("ETag");
		expect(etag).toBeTruthy();
		expect(
			(await request(chunk, { headers: { "If-None-Match": etag! } })).status,
		).toBe(304);
		const head = await request(css, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.body).toBeNull();
		expect(await (await request(css)).text()).toBe("body {}");
		s3.mockClear();
		fallback.expiresAt = Date.now() - 1;
		expect((await request(chunk)).status).toBe(404);
		expect(s3).not.toHaveBeenCalled();
	});

	it("does not probe the old deployment for hits, pins, navigations or non-versioned files", async () => {
		const { request, s3 } = site();
		expect(await (await request("/assets/current-12345678.js")).text()).toBe(
			"current",
		);
		expect(await (await request("/assets/version-12345678.html")).text()).toBe(
			"new page",
		);
		expect((await request(chunk, { method: "POST" })).status).toBe(405);
		for (const response of [
			await request("/assets/unhashed.js"),

			await request(chunk, { headers: { "Sec-Fetch-Mode": "navigate" } }),
			await request(chunk, { headers: { Accept: "text/html" } }),
			await request(chunk, { headers: { "Service-Worker": "script" } }),
			await request(`${chunk}?dpl=current`),
			await request(chunk, { headers: { "x-deployment-id": "current" } }),
		]) {
			expect(response.status).toBe(404);
		}
		expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(false);
	});

	it("keeps current response rules but never caches the previous bytes", async () => {
		const { request, objects, current } = site();
		objects.set(
			`${current}ploy-manifest.json`,
			JSON.stringify({
				version: 1,
				assets: {
					index: "ploy-assets.json",
					headers: {
						"/assets/*": {
							"Access-Control-Allow-Origin": "*",
							"Cache-Control": "public",
						},
					},
				},
			}),
		);
		const response = await request(chunk);
		expect(await response.text()).toBe(lazy);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	});

	it.each(["forbidden", "unavailable", "invalid JSON", "invalid rules"])(
		"does not serve unprotected content for an %s manifest",
		async (failure) => {
			const { request, s3, current, objects } = site();
			if (failure === "forbidden" || failure === "unavailable") {
				s3.mockResolvedValueOnce(
					new Response(null, { status: failure === "forbidden" ? 403 : 503 }),
				);
			} else {
				objects.set(
					`${current}ploy-manifest.json`,
					failure === "invalid JSON"
						? "{"
						: JSON.stringify({ version: 1, assets: { headers: "broken" } }),
				);
			}
			const response = await request("/");
			expect(response.status).toBe(503);
			expect(response.headers.get("Cache-Control")).toBe("private, no-store");
			expect(s3).toHaveBeenCalledTimes(1);
		},
	);

	it("still serves a legacy deployment after a confirmed missing manifest", async () => {
		const { request, objects, current } = site();
		objects.delete(`${current}ploy-manifest.json`);
		expect(await (await request("/")).text()).toBe("new page");
	});

	it("never bypasses the host access check", async () => {
		const { request, deployment, s3 } = site();
		Object.assign(deployment, {
			accessProtection: { signInUrl: "https://ui.example/deployment-access" },
		});
		expect((await request(chunk)).status).toBe(401);
		expect(s3).not.toHaveBeenCalled();
	});

	it.each(["503", "network"])(
		"does not cache an indexed asset read failure (%s) or serve stale bytes",
		async (failure) => {
			const path = "/assets/current-12345678.js";
			let unavailable = true;
			const { request, s3 } = cacheableSite((key) => {
				if (!unavailable || !key.endsWith(`/current/assets${path}`)) {
					return;
				}
				if (failure === "network") {
					throw new Error("storage offline");
				}
				return new Response("upstream failure", { status: 503 });
			});
			const failed = await request(path);
			expect(failed.status).toBe(503);
			expect(failed.headers.get("Cache-Control")).toBe("private, no-store");
			expect(failed.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(failed.headers.has("ETag")).toBe(false);
			expect(await failed.text()).not.toContain("upstream failure");
			expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(false);
			unavailable = false;
			const recovered = await request(path);
			expect(await recovered.text()).toBe("current");
			expect(recovered.headers.get("Cache-Control")).toBe(policy);
		},
	);

	it("does not turn a failed directory index read into a redirect or SPA fallback", async () => {
		const { request, objects, current } = site((key) =>
			key.endsWith("/assets/docs/index.html")
				? new Response(null, { status: 503 })
				: undefined,
		);
		objects.delete(`${current}ploy-manifest.json`);
		const response = await request("/docs");
		expect(response.status).toBe(503);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(response.headers.has("Location")).toBe(false);
	});

	it("keeps a confirmed storage 404 for a current asset instead of serving stale bytes", async () => {
		const { request, current, objects, s3 } = site();
		objects.delete(`${current}assets/assets/current-12345678.js`);
		expect((await request("/assets/current-12345678.js")).status).toBe(404);
		expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(false);
	});

	const lookups = [
		"old/ploy-manifest.json",
		"old/ploy-assets.json",
		"current/ploy-assets.json",
	];
	const policy = "public, max-age=31536000, immutable";
	function cacheableSite(read?: (path: string) => Response | undefined) {
		const fixture = site(read);
		fixture.objects.set(
			`${fixture.current}ploy-manifest.json`,
			JSON.stringify({
				version: 1,
				assets: {
					index: "ploy-assets.json",
					headers: {
						"/assets/*": {
							"Cache-Control": policy,
							"Access-Control-Allow-Origin": "*",
						},
					},
				},
			}),
		);
		return fixture;
	}

	it.each([
		{ window: "inside", cached: false },
		{ window: "inside", cached: true },
		{ window: "outside", cached: false },
		{ window: "outside", cached: true },
	])(
		"serves readable current bytes $window the fallback window when the index fails (cached=$cached)",
		async ({ window, cached }) => {
			let attempts = 0;
			const { request, fallback, s3 } = cacheableSite((path) => {
				if (!path.endsWith("/current/ploy-assets.json")) {
					return;
				}
				attempts++;
				return new Response(null, { status: 503 });
			});
			if (window === "outside") {
				fallback.expiresAt = Date.now() - 1;
			}
			if (cached) {
				expect(await (await request("/")).text()).toBe("new page");
			}

			const response = await request("/assets/current-12345678.js");
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("current");
			expect(response.headers.get("Cache-Control")).toBe(policy);
			expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(attempts).toBe(cached && window === "inside" ? 2 : 1);
			expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(false);
		},
	);

	it("keeps a direct miss outside the fallback window a 404 despite an index failure", async () => {
		const { request, fallback, s3 } = cacheableSite((path) =>
			path.endsWith("/current/ploy-assets.json")
				? new Response(null, { status: 503 })
				: undefined,
		);
		fallback.expiresAt = Date.now() - 1;
		const response = await request(chunk);
		expect(response.status).toBe(404);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(
			s3.mock.calls.some(([url]) => url.endsWith(`/current/assets${chunk}`)),
		).toBe(true);
		expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(false);
	});

	it.each(lookups)(
		"does not cache a transient %s lookup failure and retries the same chunk",
		async (lookup) => {
			let attempts = 0;
			const { request, s3 } = cacheableSite((path) => {
				if (!path.endsWith(`/${lookup}`)) {
					return;
				}
				attempts++;
				if (attempts === 1) {
					return new Response("storage unavailable", { status: 503 });
				}
				return undefined;
			});
			const failed = await request(chunk);
			expect(failed.status).toBe(503);
			expect(failed.headers.get("Cache-Control")).toBe("private, no-store");
			expect(failed.headers.get("Access-Control-Allow-Origin")).toBe("*");
			expect(failed.headers.has("ETag")).toBe(false);
			expect(await failed.text()).not.toContain("storage unavailable");
			if (lookup === "current/ploy-assets.json") {
				expect(
					s3.mock.calls.some(([url]) =>
						url.endsWith(`/current/assets${chunk}`),
					),
				).toBe(true);
				expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(
					false,
				);
			}

			const recovered = await request(chunk);
			expect(attempts).toBe(2);
			expect(recovered.status).toBe(200);
			expect(recovered.headers.get("Cache-Control")).toBe("private, no-store");
			expect(await recovered.text()).toBe(lazy);
		},
	);

	it.each(lookups)(
		"keeps a confirmed missing %s distinct from a failed lookup",
		async (lookup) => {
			const { request, s3 } = cacheableSite((path) =>
				path.endsWith(`/${lookup}`)
					? new Response(null, { status: 404 })
					: undefined,
			);
			const missing = await request(chunk);
			expect(missing.status).toBe(404);
			expect(missing.headers.get("Cache-Control")).toBe("no-store");
			expect(
				s3.mock.calls.some(([url]) => url.endsWith(`/old/assets${chunk}`)),
			).toBe(false);
			if (lookup === "current/ploy-assets.json") {
				expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(
					false,
				);
			}
		},
	);

	it("retries a current index failure cached by a normal page probe", async () => {
		let unavailable = true;
		const { request } = cacheableSite((path) => {
			if (unavailable && path.endsWith("/current/ploy-assets.json")) {
				throw new Error("storage offline");
			}
			return undefined;
		});
		// The page can be served directly, but a prior chunk requires both indexes.
		expect(await (await request("/")).text()).toBe("new page");
		const failed = await request(chunk);
		expect(failed.status).toBe(503);
		expect(failed.headers.get("Cache-Control")).toBe("private, no-store");
		unavailable = false;
		const recovered = await request(chunk);
		expect(recovered.status).toBe(200);
		expect(recovered.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await recovered.text()).toBe(lazy);
	});

	it.each(["dynamic", "worker without assets", "unindexed", "missing"])(
		"does not probe a %s previous build for bytes",
		async (kind) => {
			const { request, objects, old, s3 } = cacheableSite();
			if (kind === "worker without assets") {
				objects.set(
					`${old}ploy-manifest.json`,
					JSON.stringify({ version: 1, modulePack: "modules" }),
				);
			}
			if (kind === "dynamic") {
				objects.set(
					`${old}ploy-manifest.json`,
					JSON.stringify({
						version: 1,
						modulePack: "modules",
						assets: { index: "ploy-assets.json" },
					}),
				);
			}
			if (kind === "unindexed") {
				objects.set(
					`${old}ploy-manifest.json`,
					JSON.stringify({ version: 1, assets: {} }),
				);
			}
			if (kind === "missing") {
				objects.set(
					`${old}ploy-assets.json`,
					JSON.stringify({ version: 1, paths: ["/index.html"] }),
				);
			}
			const missing = await request(chunk);
			expect(missing.status).toBe(404);
			expect(missing.headers.get("Cache-Control")).toBe("no-store");
			expect(s3.mock.calls.some(([url]) => url.endsWith(chunk))).toBe(false);
		},
	);
});

describe("legacy kind compatibility", () => {
	it.each([undefined, null, "unknown", "dynamic"])(
		"keeps pre-staging static routes when evidence is %s",
		async (kind) => {
			const { request, deployment, current, objects, get, s3 } = site();
			if (kind === undefined) {
				Reflect.deleteProperty(deployment, "deploymentKind");
			} else {
				Object.assign(deployment, { deploymentKind: kind });
			}
			objects.set(`${current}assets/about.html`, "flat");
			objects.set(`${current}assets/docs/index.html`, "directory");
			objects.set(`${current}assets/404.html`, "custom error");
			objects.set(
				`${current}ploy-assets.json`,
				JSON.stringify({
					version: 1,
					paths: [
						"/index.html",
						"/about.html",
						"/docs/index.html",
						"/404.html",
						"/main.js",
					],
				}),
			);
			objects.set(
				`${current}ploy-manifest.json`,
				JSON.stringify({
					version: 1,
					assets: {
						index: "ploy-assets.json",
						redirects: [{ from: "/about", to: "/other" }],
						headers: { "/*": { "X-Rule": "applied" } },
					},
				}),
			);
			const page = await request("/about", {
				headers: { "X-Ploy-Deployment-Kind": "static" },
			});
			expect(page.status).toBe(200);
			expect(page.headers.has("X-Rule")).toBe(false);
			expect(await page.text()).toBe("new page");
			expect(await (await request("/docs")).text()).toBe("directory");
			expect(await (await request("/missing")).text()).toBe("new page");
			expect((await request("/users/john.doe")).status).toBe(404);
			expect((await request("/about", { method: "POST" })).status).toBe(404);
			const miss = await request(chunk);
			expect(miss.status).toBe(404);
			expect(miss.headers.get("Cache-Control")).toBe("no-store");
			expect(s3.mock.calls.some(([url]) => url.includes("/old/"))).toBe(false);
			Object.assign(deployment, {
				accessProtection: { signInUrl: "https://ui.example/deployment-access" },
			});
			const member = await request("/main.js", {
				headers: { Cookie: "ploy-access=0123456789abcdef" },
			});
			expect(await member.text()).toBe("new script");
			expect(member.headers.get("Cache-Control")).toBe("private, no-store");
			expect((await request("/main.js")).status).toBe(401);
			expect(get).not.toHaveBeenCalled();
		},
	);

	it.each(["dynamic", "static"])(
		"isolates warm manifest and index entries starting with legacy %s",
		async (first) => {
			const { request, deployment, objects, current, s3, get } = site();
			Reflect.deleteProperty(deployment, "deploymentKind");
			const other = first === "dynamic" ? "static" : "dynamic";
			for (const kind of [first, other, first]) {
				deployment.projectKind = kind;
				const page = await request("/settings");
				expect(await page.text()).toBe(
					kind === "dynamic" ? "worker" : "new page",
				);
			}
			expect(get).toHaveBeenCalledTimes(first === "dynamic" ? 2 : 1);
			objects.set(`${current}assets/settings.html`, "typed page");
			objects.set(
				`${current}ploy-assets.json`,
				JSON.stringify({ version: 1, paths: ["/settings.html"] }),
			);
			Object.assign(deployment, {
				projectKind: "static",
				deploymentKind: "static",
			});
			expect(await (await request("/settings")).text()).toBe("typed page");
			Reflect.deleteProperty(deployment, "deploymentKind");
			expect(await (await request("/settings")).text()).toBe("new page");
			for (const key of ["ploy-manifest.json", "ploy-assets.json"]) {
				expect(s3.mock.calls.filter(([url]) => url.endsWith(key))).toHaveLength(
					3,
				);
			}
		},
	);

	it("does not reuse a permissive legacy read for a recorded static deployment", async () => {
		const { request, deployment } = site((path) =>
			path.endsWith("/ploy-manifest.json")
				? new Response(null, { status: 403 })
				: undefined,
		);
		Reflect.deleteProperty(deployment, "deploymentKind");
		expect(await (await request("/")).text()).toBe("new page");
		deployment.deploymentKind = "static";
		const strict = await request("/");
		expect(strict.status).toBe(503);
		expect(strict.headers.get("Cache-Control")).toContain("no-store");
	});
});
