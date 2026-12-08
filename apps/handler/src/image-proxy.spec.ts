import { describe, expect, it, vi } from "vitest";

import { handleImageProxy, localImageAssetPath } from "./image-proxy.js";

const fsDir = "sites/project/deployment/";

function createEnv(internetResponse?: Response) {
	const s3Fetch = vi.fn(
		async (_url: string | Request, _init?: RequestInit) =>
			new Response("image-bytes", { status: 200 }),
	);
	const internetFetch = vi.fn(
		async (_url: string | Request, _init?: RequestInit) =>
			internetResponse ?? new Response("", { status: 404 }),
	);
	return {
		s3Fetch,
		internetFetch,
		env: {
			S3_BUCKET: "bucket",
			S3_ENDPOINT: "http://s3.local",
			S3_ACCESS_KEY_ID: "key",
			S3_SECRET_ACCESS_KEY: "secret",
			s3: { fetch: s3Fetch },
			internet: { fetch: internetFetch },
		},
	};
}

function requestedPath(call: [string | Request, RequestInit?]): string {
	const [url] = call;
	return new URL(typeof url === "string" ? url : url.url).pathname;
}

describe("localImageAssetPath", () => {
	it("keeps the path of a relative image", () => {
		expect(localImageAssetPath("/images/logo.png")).toBe("/images/logo.png");
		expect(localImageAssetPath("/images/logo.png?v=2")).toBe(
			"/images/logo.png",
		);
		expect(localImageAssetPath("/caf%C3%A9.png")).toBe("/caf\u00e9.png");
		// Literal dot segments resolve against the assets root and stay inside it.
		expect(localImageAssetPath("/../worker.js")).toBe("/worker.js");
		expect(localImageAssetPath("/x/../../worker.js")).toBe("/worker.js");
	});

	it("rejects paths that leave the deployment's assets", () => {
		for (const imageUrl of [
			"/x%2F..%2F..%2Fworker.js",
			"/x/%2e%2e%2F%2e%2e%2Fworker.js",
			"/.%2F..%2Fother-project/deployment/assets/a.png",
			"//evil.example/a.png",
			"/\\evil.example/a.png",
			"images/logo.png",
			"/%E0%A4%A.png",
			"/cdn-cgi/_next_cache/__fetch/build/key",
			"//cdn-cgi/_next_cache",
			"/cdn-cgi//_next_cache/build/index.cache",
			"/cdn-cgi%2F_next_cache/build/index.cache",
			"/cdn-cgi/%5Fnext_cache/build/index.cache",
		]) {
			expect(localImageAssetPath(imageUrl), imageUrl).toBeNull();
		}
	});
});

describe("handleImageProxy", () => {
	it("reads relative images from the deployment's assets", async () => {
		const { env, s3Fetch } = createEnv();

		const response = await handleImageProxy({
			imageUrl: "/images/logo.png",
			fsDir,
			env,
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("image/png");
		expect(await response.text()).toBe("image-bytes");
		expect(s3Fetch.mock.calls.map(requestedPath)).toEqual([
			`/bucket/${fsDir}assets/images/logo.png`,
		]);
	});

	it("never reads storage outside the deployment's assets", async () => {
		const { env, s3Fetch } = createEnv();

		for (const imageUrl of [
			"/x%2F..%2Fworker.js",
			"/x%2F..%2F..%2F..%2Fother-project%2Fdeployment%2Fworker.js",
			"/cdn-cgi/_next_cache/__fetch/build/key",
		]) {
			const response = await handleImageProxy({ imageUrl, fsDir, env });
			expect(response.status, imageUrl).toBe(400);
		}
		expect(s3Fetch).not.toHaveBeenCalled();
	});

	it("serves external images with an inert policy", async () => {
		const { env, internetFetch } = createEnv(
			new Response("<svg></svg>", {
				headers: { "Content-Type": "image/svg+xml" },
			}),
		);

		const response = await handleImageProxy({
			imageUrl: "https://images.example/logo.svg",
			fsDir,
			env,
		});

		expect(internetFetch).toHaveBeenCalledWith(
			"https://images.example/logo.svg",
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
		expect(response.headers.get("Content-Security-Policy")).toContain(
			"sandbox",
		);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	it("refuses external responses that are not images", async () => {
		const { env } = createEnv(
			new Response("<script>alert(1)</script>", {
				headers: { "Content-Type": "text/html" },
			}),
		);

		const response = await handleImageProxy({
			imageUrl: "https://attacker.example/page.html",
			fsDir,
			env,
		});

		expect(response.status).toBe(400);
		expect(response.headers.get("Content-Type")).not.toContain("text/html");
	});

	it.each([
		["a missing content type", {}],
		[
			"a non-image media type with image parameters",
			{
				"Content-Type": "text/html; image/png",
			},
		],
		[
			"application/octet-stream",
			{ "Content-Type": "application/octet-stream" },
		],
	])(
		"refuses external responses with %s without reading them",
		async (_, headers) => {
			const cancel = vi.fn();
			const body = new ReadableStream<Uint8Array>({ cancel });
			const { env } = createEnv(new Response(body, { headers }));

			const response = await handleImageProxy({
				imageUrl: "https://attacker.example/page",
				fsDir,
				env,
			});

			expect(response.status).toBe(400);
			expect(cancel).toHaveBeenCalled();
		},
	);
});
