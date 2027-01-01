import { describe, expect, it, vi } from "vitest";

import handler, { tryServeDynamicAsset } from "./serve.js";

import type { BuildManifest } from "./load.js";

const raw: BuildManifest = { version: 1, assets: { encoding: "raw-media-v1" } };
const indexed: BuildManifest = {
	version: 1,
	assets: { ...raw.assets, index: "ploy-assets.json" },
};
let sequence = 0;

// Exercise the real handler, including signed requests through its S3 binding.
function site(manifest: BuildManifest | null, path = "/movie.MP4") {
	const deploymentId = `media-${String(sequence++)}`;
	const deployment = {
		projectId: "project",
		deploymentId,
		projectKind: "static",
		deploymentKind: "static",
		organizationId: "org",
	};
	const prefix = `/ploy/sites/project/${deploymentId}`;
	const object = vi.fn<(request: Request) => Response>();
	const get = vi.fn();
	const env = {
		loader: { get },
		memoryCache: {
			read: async (key: string) =>
				key === `build-manifest:static:${deploymentId}`
					? { manifest }
					: { deployment },
		},
		s3: {
			fetch: async (url: string, init?: RequestInit) => {
				const request = new Request(url, init);
				if (new URL(url).pathname === `${prefix}/ploy-assets.json`) {
					return Response.json({ version: 1, paths: [path] });
				}
				return object(request);
			},
		},
		S3_BUCKET: "ploy",
		S3_ENDPOINT: "http://s3.local",
		S3_REGION: "us-east-1",
		S3_ACCESS_KEY_ID: "key",
		S3_SECRET_ACCESS_KEY: "secret",
	};
	async function serve(headers: Record<string, string> = {}, method = "GET") {
		const response = await handler.fetch(
			new Request(`https://static.example${path}?dpl=${deploymentId}`, {
				method,
				headers,
			}),
			env as never,
			{} as never,
		);
		expect(get).not.toHaveBeenCalled();
		return response;
	}
	return { serve, object, url: `http://s3.local${prefix}/assets${path}` };
}

function full() {
	return new Response("video", { headers: { "Content-Length": "5" } });
}

function partial() {
	return new Response("eo", {
		status: 206,
		headers: { "Content-Range": "bytes 3-4/5", "Content-Length": "2" },
	});
}

describe("static media byte ranges", () => {
	it.each(["bytes=3-4", "bytes=3-", "bytes=-2"])(
		"forwards %s to the pinned deployment and streams a 206",
		async (range) => {
			for (const manifest of [indexed, raw]) {
				const { serve, object, url } = site(manifest);
				object.mockImplementation(partial);
				const response = await serve({
					Range: range,
					"Accept-Encoding": "gzip",
				});
				expect(object).toHaveBeenCalledTimes(1);
				const [request] = object.mock.calls[0];
				expect(request.url).toBe(url);
				expect(request.headers.get("Range")).toBe(range);
				expect(response.status).toBe(206);
				expect(response.headers.get("Content-Type")).toBe("video/mp4");
				expect(response.headers.get("Content-Range")).toBe("bytes 3-4/5");
				expect(response.headers.get("Content-Length")).toBe("2");
				expect(response.headers.get("Accept-Ranges")).toBe("bytes");
				expect(response.headers.has("Content-Encoding")).toBe(false);
				expect(await response.text()).toBe("eo");
			}
		},
	);

	it("announces the full size on HEAD without downloading bytes or forwarding Range", async () => {
		const { serve, object } = site(raw, "/file.pdf");
		object.mockReturnValue(
			new Response(null, { headers: { "Content-Length": "5" } }),
		);
		const response = await serve({ Range: "bytes=0-1" }, "HEAD");
		expect(object.mock.calls[0][0].method).toBe("HEAD");
		expect(object.mock.calls[0][0].headers.has("Range")).toBe(false);
		expect(response.status).toBe(200);
		expect(response.headers.get("Accept-Ranges")).toBe("bytes");
		expect(response.headers.get("Content-Length")).toBe("5");
		expect(response.body).toBeNull();
	});

	it("honors a matching strong If-Range and revalidates before applying ranges", async () => {
		for (const manifest of [indexed, raw]) {
			const { serve, object } = site(manifest);
			object.mockImplementation(full);
			const initial = await serve();
			const etag = initial.headers.get("ETag")!;
			expect(etag).toMatch(/^"/);
			expect(initial.headers.get("Accept-Ranges")).toBe("bytes");
			expect(await initial.text()).toBe("video");
			const range = { Range: "bytes=3-" };
			for (const validator of [
				'"older"',
				`W/${etag}`,
				"Mon, 01 Jan 2024 00:00:00 GMT",
			]) {
				const fullResponse = await serve({ ...range, "If-Range": validator });
				expect(fullResponse.status).toBe(200);
				expect(object.mock.calls.at(-1)?.[0].headers.has("Range")).toBe(false);
			}
			object.mockImplementationOnce(partial);
			const response = await serve({ ...range, "If-Range": etag });
			expect(response.status).toBe(206);
			expect(response.headers.get("ETag")).toBe(etag);
			object.mockClear().mockReturnValue(new Response(null));
			const hit = await serve({ ...range, "If-None-Match": `W/${etag}` });
			expect(hit.status).toBe(304);
			expect(hit.body).toBeNull();
			expect(object.mock.calls.map(([r]) => r.method)).toEqual(
				manifest === indexed ? [] : ["HEAD"],
			);
		}
	});

	it.each([true, false])(
		"reports an unsatisfiable range without the storage error (size provided: %s)",
		async (hasSize) => {
			const { serve, object } = site(raw);
			object
				.mockReturnValueOnce(
					new Response("storage error", {
						status: 416,
						headers: hasSize ? { "Content-Range": "bytes */5" } : {},
					}),
				)
				.mockReturnValueOnce(
					new Response(null, { headers: { "Content-Length": "5" } }),
				);
			const response = await serve({ Range: "bytes=9-" });
			expect(response.status).toBe(416);
			expect(response.headers.get("Content-Range")).toBe("bytes */5");
			expect(response.body).toBeNull();
			expect(object.mock.calls.map(([r]) => r.method)).toEqual(
				hasSize ? ["GET"] : ["GET", "HEAD"],
			);
		},
	);

	it.each(["bytes=0-1,3-4", "items=0-1", "bytes=4-1", "bytes=-"])(
		"ignores unsupported Range %s",
		async (range) => {
			const { serve, object } = site(raw);
			object.mockImplementation(full);
			const response = await serve({ Range: range });
			expect(response.status).toBe(200);
			expect(object.mock.calls[0][0].headers.has("Range")).toBe(false);
			expect(await response.text()).toBe("video");
		},
	);

	it("does not claim partial content when the store ignored the range", async () => {
		const { serve, object } = site(raw);
		object.mockImplementation(full);
		const response = await serve({ Range: "bytes=3-" });
		expect(response.status).toBe(200);
		expect(response.headers.has("Content-Range")).toBe(false);
		expect(await response.text()).toBe("video");
	});

	it("does not range legacy, unknown or gzipped representations", async () => {
		for (const manifest of [
			null,
			{ version: 1, assets: {} },
			{ version: 1, assets: { encoding: "unknown" } },
			raw,
		]) {
			const { serve, object } = site(
				manifest,
				manifest === raw ? "/index.txt" : "/clip.mp4",
			);
			object.mockReturnValue(
				new Response("complete", { headers: { "Content-Encoding": "gzip" } }),
			);
			const response = await serve({
				Range: "bytes=1-2",
				"Accept-Encoding": "gzip",
			});
			expect(object.mock.calls[0][0].headers.has("Range")).toBe(false);
			expect(response.status).toBe(200);
			expect(response.headers.has("Accept-Ranges")).toBe(false);
			expect(response.headers.get("Content-Encoding")).toBe("gzip");
			expect(await response.text()).toBe("complete");
		}
	});

	it("never returns gzip fragments, incomplete range metadata or storage errors as media", async () => {
		for (const response of [
			new Response("fragment", {
				status: 206,
				headers: { "Content-Range": "bytes 0-1/5", "Content-Encoding": "gzip" },
			}),
			new Response("fragment", { status: 206 }),
			new Response("storage error", { status: 503 }),
		]) {
			const { serve, object } = site(raw);
			object.mockReturnValue(response);
			const result = await serve({ Range: "bytes=0-1" });
			expect(result.status).toBe(502);
			expect(result.headers.get("Cache-Control")).toBe("private, no-store");
			expect(result.body).toBeNull();
			expect(response.bodyUsed).toBe(true);
		}
	});

	it("still serves identity objects when the manifest is unavailable", async () => {
		const { serve, object } = site(null);
		object.mockImplementation(full);
		const response = await serve({
			Range: "bytes=3-",
			"Accept-Encoding": "gzip",
		});
		expect(response.status).toBe(200);
		expect(response.headers.has("Content-Encoding")).toBe(false);
		expect(await response.text()).toBe("video");
	});

	it("never enables raw storage for a worker's manifest", async () => {
		const request = vi.fn();
		const response = await tryServeDynamicAsset(
			{ getObject: vi.fn(), getObjectResponse: async () => full() },
			"sites/project/dynamic/",
			"/clip.mp4",
			new Request("https://dynamic.example/clip.mp4", {
				headers: { Range: "bytes=3-" },
			}),
			raw,
			{ rawStorage: () => ({ request }) },
		);
		expect(request).not.toHaveBeenCalled();
		expect(response?.status).toBe(200);
		expect(await response?.text()).toBe("video");
	});
});
