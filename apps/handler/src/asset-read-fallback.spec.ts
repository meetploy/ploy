import { describe, expect, it, vi } from "vitest";

import handler from "./serve.js";

// The manifest always loads. Fail only the individual object GET, after the
// worker is already available through the loader (no factory or code fetch).
function fixture(
	kind: "dynamic" | "legacy-static" | "static",
	withAssets: boolean,
	failedPath: string,
	failure: 403 | 503 | "network",
) {
	const workerFetch = vi.fn(
		async (request: Request) =>
			new Response(request.method === "HEAD" ? null : "worker", {
				headers: { "X-Source": "worker" },
			}),
	);
	const worker = { getEntrypoint: () => ({ fetch: workerFetch }) };
	const get = vi.fn(() => worker);
	const reads: string[] = [];
	const manifest = {
		version: 1,
		...(withAssets ? { assets: {} } : { mainModule: "worker.js" }),
	};
	const env = {
		S3_BUCKET: "ploy",
		S3_ENDPOINT: "http://s3.local",
		S3_REGION: "us-east-1",
		S3_ACCESS_KEY_ID: "key",
		S3_SECRET_ACCESS_KEY: "secret",
		loader: { get },
		memoryCache: {
			async read(key: string, load: () => Promise<{ value: unknown }>) {
				if (key.startsWith("deployment:")) {
					return {
						deployment: {
							projectId: "project",
							deploymentId: "deployment",
							organizationId: "org",
							projectKind: kind === "dynamic" ? "dynamic" : "static",
							deploymentKind: kind === "legacy-static" ? null : kind,
						},
					};
				}
				return (await load()).value;
			},
		},
		s3: {
			async fetch(url: string) {
				const path = new URL(url).pathname.replace(
					"/ploy/sites/project/deployment/",
					"",
				);
				reads.push(path);
				if (path === "ploy-manifest.json") {
					return Response.json(manifest);
				}
				if (path === failedPath) {
					if (failure === "network") {
						throw new Error("object read offline");
					}
					return new Response("storage failure", { status: failure });
				}
				if (path === "assets/index.html") {
					return new Response("home");
				}
				return new Response(null, { status: 404 });
			},
		},
	};
	return {
		get,
		reads,
		workerFetch,
		visit: (path: string, method: string) =>
			handler.fetch(
				new Request(`https://app.example${path}`, { method }),
				env as never,
				{} as never,
			),
	};
}

describe("asset object read failures", () => {
	it.each([
		["GET", "/data.json", true, 503],
		["HEAD", "/style.css", true, "network"],
		["GET", "/legacy.js", false, 403],
		["HEAD", "/_next/chunk", false, 503],
	] as const)(
		"keeps the loaded worker reachable for %s %s",
		async (method, path, withAssets, failure) => {
			const key = `assets${path}`;
			const { visit, reads, workerFetch } = fixture(
				"dynamic",
				withAssets,
				key,
				failure,
			);
			const response = await visit(path, method);
			expect(reads).toEqual(["ploy-manifest.json", key]);
			expect(response.status).toBe(200);
			expect(response.headers.get("X-Source")).toBe("worker");
			expect(await response.text()).toBe(method === "HEAD" ? "" : "worker");
			expect(workerFetch).toHaveBeenCalledTimes(1);
		},
	);

	it("tries the root index after a failed legacy directory read", async () => {
		const { visit, reads, get } = fixture(
			"legacy-static",
			true,
			"assets/docs/index.html",
			503,
		);
		const response = await visit("/docs", "GET");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("home");
		expect(reads).toEqual([
			"ploy-manifest.json",
			"assets/docs/index.html",
			"assets/index.html",
		]);
		expect(get).not.toHaveBeenCalled();
	});

	it("fails closed instead of serving the root index for a recorded static site", async () => {
		const { visit, reads, get } = fixture(
			"static",
			true,
			"assets/docs/index.html",
			503,
		);
		const response = await visit("/docs", "GET");
		expect(response.status).toBe(503);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(response.body).toBeNull();
		expect(reads).toContain("assets/docs/index.html");
		expect(reads).not.toContain("assets/index.html");
		expect(get).not.toHaveBeenCalled();
	});
});
