import { describe, expect, it, vi } from "vitest";

import handler, { tryServeDynamicAsset } from "./serve.js";

import type { BuildManifest } from "./load.js";

describe("framework asset routing boundaries", () => {
	it.each(["GET", "HEAD"])(
		"keeps %s conditional requests behind worker-first middleware",
		async (method) => {
			const workerFetch = vi.fn(
				async () =>
					new Response(method === "HEAD" ? null : "Denied", { status: 403 }),
			);
			const s3Fetch = vi.fn();
			const manifest: BuildManifest = {
				version: 1,
				assets: {
					binding: "ASSETS",
					index: "ploy-assets.json",
					runWorkerFirst: true,
					htmlHandling: "none",
				},
			};
			const memoryRead = vi
				.fn()
				.mockResolvedValueOnce({
					deployment: {
						projectId: "project",
						deploymentId: "deployment",
						organizationId: "org",
						projectKind: "dynamic",
					},
				})
				.mockResolvedValueOnce({ manifest });
			const response = await handler.fetch(
				new Request("https://framework.example/protected.txt", {
					method,
					headers: { "If-None-Match": "*" },
				}),
				{
					memoryCache: { read: memoryRead },
					loader: {
						get: () => ({ getEntrypoint: () => ({ fetch: workerFetch }) }),
					},
					s3: { fetch: s3Fetch },
					RESPONSE_COMPRESSION: "edge",
				} as never,
				{} as never,
			);
			expect(response.status).toBe(403);
			expect(workerFetch).toHaveBeenCalledTimes(1);
			expect(s3Fetch).not.toHaveBeenCalled();
		},
	);
	it("treats framework ASSETS as exact files, not extensionless routes, SPA or HTML candidates", async () => {
		const client = {
			getObject: vi.fn(async () =>
				JSON.stringify({
					version: 1,
					paths: [
						"/about.html",
						"/docs/index.html",
						"/logo",
						"/_nuxt/chunk-abc12345.js",
					],
				}),
			),
			getObjectResponse: vi.fn(async () => new Response("asset")),
		};
		const manifest: BuildManifest = {
			version: 1,
			assets: { index: "ploy-assets.json", htmlHandling: "none" },
		};
		const serve = (path: string) =>
			tryServeDynamicAsset(
				client,
				"framework-exact/",
				path,
				new Request(`https://framework.example${path}`),
				manifest,
			);
		for (const path of ["/about", "/docs/", "/api/data.json", "/_next/image"]) {
			expect(await serve(path)).toBeNull();
		}
		expect(client.getObjectResponse).not.toHaveBeenCalled();
		expect((await serve("/logo"))?.status).toBe(200);
		expect(
			(await serve("/_nuxt/chunk-abc12345.js"))?.headers.get("Cache-Control"),
		).toBe("public, max-age=31536000, immutable");
	});
});
