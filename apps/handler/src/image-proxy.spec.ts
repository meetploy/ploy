import { describe, expect, it, vi } from "vitest";

import {
	externalImageContentType,
	handleImageProxy,
	localImageAssetPath,
} from "./image-proxy.js";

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
		expect(localImageAssetPath("/my logo.png")).toBe("/my logo.png");
		expect(localImageAssetPath("/.well-known/icon.png")).toBe(
			"/.well-known/icon.png",
		);
		expect(localImageAssetPath("/img/.hidden..v2.png")).toBe(
			"/img/.hidden..v2.png",
		);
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

describe("externalImageContentType", () => {
	it("forwards only the bare image type", () => {
		expect(externalImageContentType("image/png")).toBe("image/png");
		expect(externalImageContentType(" Image/SVG+XML ; charset=utf-8")).toBe(
			"image/svg+xml",
		);
		expect(externalImageContentType("image/vnd.microsoft.icon")).toBe(
			"image/vnd.microsoft.icon",
		);
	});

	it("rejects anything that is not exactly one image type", () => {
		for (const header of [
			null,
			"",
			"text/html",
			"text/html; image/png",
			"image/png, text/html",
			"image/png,text/html",
			"image/",
			"image/png html",
			"imagex/png",
		]) {
			expect(externalImageContentType(header), String(header)).toBeNull();
		}
	});
});

describe("handleImageProxy", () => {
	it("reads relative images from the deployment's assets", async () => {
		const { env, s3Fetch } = createEnv();

		const response = await handleImageProxy({
			method: "GET",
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
			const response = await handleImageProxy({
				method: "GET",
				imageUrl,
				fsDir,
				env,
			});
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
			method: "GET",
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

	it("streams external images", async () => {
		const chunk = new Uint8Array(64 * 1024);
		chunk.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const chunks = 20;
		const createImage = () => {
			const image = { pulls: 0, cancel: vi.fn() };
			const { env } = createEnv(
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								if (image.pulls === chunks) {
									controller.close();
									return;
								}
								image.pulls++;
								controller.enqueue(chunk);
							},
							cancel: image.cancel,
						},
						{ highWaterMark: 0 },
					),
				),
			);
			return { image, env };
		};
		const imageUrl = "https://images.example/photo.png";

		const read = createImage();
		const response = await handleImageProxy({
			method: "GET",
			imageUrl,
			fsDir,
			env: read.env,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("image/png");
		expect(read.image.pulls).toBe(1);
		const content = new Uint8Array(await response.arrayBuffer());
		expect(content.byteLength).toBe(chunks * chunk.byteLength);
		expect(content.subarray(0, 8)).toEqual(chunk.subarray(0, 8));

		const left = createImage();
		const unread = await handleImageProxy({
			method: "GET",
			imageUrl,
			fsDir,
			env: left.env,
		});
		await unread.body?.cancel();
		expect(left.image.pulls).toBe(1);
		expect(left.image.cancel).toHaveBeenCalledOnce();

		const head = createImage();
		const answer = await handleImageProxy({
			method: "HEAD",
			imageUrl,
			fsDir,
			env: head.env,
		});
		expect(answer.status).toBe(200);
		expect(answer.body).toBeNull();
		expect(head.image.pulls).toBe(1);
		expect(head.image.cancel).toHaveBeenCalledOnce();
	});

	it("recognizes external images whose first bytes arrive separately", async () => {
		const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
		const { env } = createEnv(
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						for (const byte of png) {
							controller.enqueue(new Uint8Array([byte]));
						}
						controller.close();
					},
				}),
			),
		);

		const response = await handleImageProxy({
			method: "GET",
			imageUrl: "https://images.example/photo",
			fsDir,
			env,
		});

		expect(response.headers.get("Content-Type")).toBe("image/png");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(
			new Uint8Array(png),
		);
	});

	it("serves external images by their bytes when the content type is generic", async () => {
		const png = new Uint8Array([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
		]);
		const avif = new Uint8Array([
			0x00,
			0x00,
			0x00,
			0x1c,
			0x66,
			0x74,
			0x79,
			0x70,
			0x61,
			0x76,
			0x69,
			0x66,
			...new Array<number>(16).fill(0),
		]);
		for (const [body, headers, expected] of [
			[png, { "Content-Type": "binary/octet-stream" }, "image/png"],
			[png, { "Content-Type": "application/octet-stream" }, "image/png"],
			[png, {}, "image/png"],
			[avif, { "Content-Type": "text/plain" }, "image/avif"],
			[
				new TextEncoder().encode("<svg></svg>"),
				{ "Content-Type": "application/octet-stream" },
				"image/svg+xml",
			],
			[
				new TextEncoder().encode("opaque"),
				{ "Content-Type": "image/avif; charset=binary" },
				"image/avif",
			],
		] as const) {
			const { env } = createEnv(new Response(body, { headers }));

			const response = await handleImageProxy({
				method: "GET",
				imageUrl: "https://bucket.example/photo",
				fsDir,
				env,
			});

			expect(response.status, expected).toBe(200);
			expect(response.headers.get("Content-Type")).toBe(expected);
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
		}
	});

	it("refuses content type lists even when they start with an image", async () => {
		const { env } = createEnv(
			new Response("<script>alert(1)</script>", {
				headers: { "Content-Type": "image/png, text/html" },
			}),
		);

		const response = await handleImageProxy({
			method: "GET",
			imageUrl: "https://attacker.example/page",
			fsDir,
			env,
		});

		expect(response.status).toBe(400);
	});

	it("refuses content types a browser could read as another type", async () => {
		const headers = new Headers();
		headers.append("Content-Type", "image/png");
		headers.append("Content-Type", "text/html");
		const { env } = createEnv(
			new Response("<script>alert(1)</script>", { headers }),
		);

		const response = await handleImageProxy({
			method: "GET",
			imageUrl: "https://attacker.example/page.png",
			fsDir,
			env,
		});

		expect(response.status).toBe(400);
		expect(response.headers.get("Content-Type")).not.toContain("text/html");
	});

	it("keeps double-encoded dot segments as literal names inside the assets", async () => {
		const { env, s3Fetch } = createEnv();

		await handleImageProxy({
			method: "GET",
			imageUrl: "/x%252F..%252Fworker.png",
			fsDir,
			env,
		});

		expect(s3Fetch.mock.calls.map(requestedPath)).toEqual([
			`/bucket/${fsDir}assets/x%252F..%252Fworker.png`,
		]);
	});

	it("refuses external responses that are not images", async () => {
		const { env } = createEnv(
			new Response("<script>alert(1)</script>", {
				headers: { "Content-Type": "text/html" },
			}),
		);

		const response = await handleImageProxy({
			method: "GET",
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
	])("refuses non-image bytes served with %s", async (_, headers) => {
		const { env } = createEnv(
			new Response("<script>alert(1)</script>", { headers }),
		);

		const response = await handleImageProxy({
			method: "GET",
			imageUrl: "https://attacker.example/page",
			fsDir,
			env,
		});

		expect(response.status).toBe(400);
		expect(response.headers.get("Content-Type")).not.toContain("text/html");
	});
});
