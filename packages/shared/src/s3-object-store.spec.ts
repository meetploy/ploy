import { describe, expect, it } from "vitest";

import {
	S3_MULTIPART_PART_SIZE,
	createS3FsObjectStore,
	createS3RequestClient,
	fsObjectPrefix,
} from "./s3-object-store.js";

interface Call {
	method: string;
	url: URL;
	headers: Headers;
	body: Uint8Array | null;
}

function fakeS3(
	respond: (call: Call) => Response | Promise<Response> = () =>
		new Response(null, { headers: { ETag: '"etag"' } }),
) {
	const calls: Call[] = [];
	const client = createS3RequestClient(
		{
			endpoint: "https://storage.example",
			bucket: "bucket",
			region: "auto",
			accessKeyId: "AKID",
			secretAccessKey: "secret",
		},
		async (input, init) => {
			const body =
				init?.body === undefined || init.body === null
					? null
					: new Uint8Array(await new Response(init.body).arrayBuffer());
			const call = {
				method: init?.method ?? "GET",
				url: new URL(input),
				headers: new Headers(init?.headers),
				body,
			};
			calls.push(call);
			return await respond(call);
		},
	);
	return {
		calls,
		store: createS3FsObjectStore(client, fsObjectPrefix("org_1", "uploads")),
	};
}

describe("S3 object store", () => {
	it("signs requests with an unsigned payload below the binding's prefix", async () => {
		const { calls, store } = fakeS3();
		await store.put("a b/ä(1).png", new Uint8Array([1, 2, 3]), {
			httpMetadata: { contentType: "image/png", cacheControl: "max-age=60" },
			customMetadata: { owner: "u1" },
		});

		const [call] = calls;
		expect(call.method).toBe("PUT");
		expect(call.url.pathname).toBe(
			"/bucket/fs/org_1/uploads/a%20b/%C3%A4%281%29.png",
		);
		expect(call.headers.get("x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
		expect(call.headers.get("Content-Type")).toBe("image/png");
		expect(call.headers.get("Cache-Control")).toBe("max-age=60");
		expect(call.headers.get("Content-Length")).toBe("3");
		expect(call.headers.get("Authorization")).toMatch(
			/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-meta-ploy-custom, Signature=[0-9a-f]{64}$/,
		);
		expect(call.body).toEqual(new Uint8Array([1, 2, 3]));
	});

	it("uploads streams of unknown length in parts", async () => {
		const { calls, store } = fakeS3((call) => {
			if (call.url.searchParams.has("uploads")) {
				return new Response(
					"<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>",
				);
			}
			if (call.url.searchParams.has("partNumber")) {
				return new Response(null, {
					headers: {
						ETag: `"part-${call.url.searchParams.get("partNumber")}"`,
					},
				});
			}
			return new Response(
				"<CompleteMultipartUploadResult><ETag>&quot;final-2&quot;</ETag></CompleteMultipartUploadResult>",
			);
		});
		const chunk = 1024 * 1024;
		const chunks = S3_MULTIPART_PART_SIZE / chunk + 1;
		const size = chunks * chunk;
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent === chunks) {
					controller.close();
					return;
				}
				sent++;
				controller.enqueue(new Uint8Array(chunk));
			},
		});
		const meta = await store.put("big.bin", body, {
			httpMetadata: { contentType: "application/octet-stream" },
		});

		expect(meta).toMatchObject({ size, etag: "final-2" });
		expect(calls.map((call) => call.url.search)).toEqual([
			"?uploads=",
			"?partNumber=1&uploadId=up-1",
			"?partNumber=2&uploadId=up-1",
			"?uploadId=up-1",
		]);
		expect(calls[1].body?.byteLength).toBe(S3_MULTIPART_PART_SIZE);
		expect(calls[2].body?.byteLength).toBe(chunk);
		expect(new TextDecoder().decode(calls[3].body!)).toBe(
			'<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"part-1"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"part-2"</ETag></Part></CompleteMultipartUpload>',
		);
	});

	it("aborts a multipart upload that fails", async () => {
		const { calls, store } = fakeS3((call) => {
			if (call.url.searchParams.has("uploads")) {
				return new Response("<UploadId>up-1</UploadId>");
			}
			if (call.method === "DELETE") {
				return new Response(null, { status: 204 });
			}
			return new Response("<Error><Code>InternalError</Code></Error>", {
				status: 500,
			});
		});
		await expect(
			store.put(
				"big.bin",
				new Response(new Uint8Array(S3_MULTIPART_PART_SIZE + 1)).body!,
				{ httpMetadata: { contentType: "application/octet-stream" } },
			),
		).rejects.toThrow("Object storage upload part failed (500 InternalError)");
		expect(calls.at(-1)).toMatchObject({ method: "DELETE" });
		expect(calls.at(-1)?.url.search).toBe("?uploadId=up-1");
	});

	it("reads ranges and metadata", async () => {
		const { calls, store } = fakeS3(
			() =>
				new Response("234", {
					status: 206,
					headers: {
						"Content-Range": "bytes 2-4/10",
						"Content-Type": "text/plain",
						ETag: '"abc"',
						"Last-Modified": "Wed, 01 Jan 2025 00:00:00 GMT",
						"x-amz-meta-ploy-custom": "eyJvd25lciI6InUxIn0",
					},
				}),
		);
		const result = await store.get("data.txt", {
			range: { offset: 2, length: 3 },
		});

		expect(calls[0].headers.get("Range")).toBe("bytes=2-4");
		expect(result).toMatchObject({
			status: 206,
			range: { offset: 2, length: 3 },
			meta: {
				key: "data.txt",
				size: 10,
				etag: "abc",
				contentType: "text/plain",
				customMetadata: { owner: "u1" },
				uploaded: "2025-01-01T00:00:00.000Z",
			},
		});
		expect(await new Response(result!.body).text()).toBe("234");
	});

	it("returns null for missing objects", async () => {
		const { store } = fakeS3(() => new Response(null, { status: 404 }));
		expect(await store.get("missing")).toBeNull();
		expect(await store.head("missing")).toBeNull();
	});

	it("lists below the prefix with a cursor", async () => {
		const { calls, store } = fakeS3(
			() =>
				new Response(`<?xml version="1.0"?>
<ListBucketResult>
	<IsTruncated>true</IsTruncated>
	<Contents><Key>fs/org_1/uploads/a&amp;b.txt</Key><LastModified>2025-01-01T00:00:00.000Z</LastModified><ETag>"e1"</ETag><Size>3</Size></Contents>
	<CommonPrefixes><Prefix>fs/org_1/uploads/dir/</Prefix></CommonPrefixes>
</ListBucketResult>`),
		);
		const result = await store.list({
			prefix: "a",
			limit: 2,
			cursor: "0",
			delimiter: "/",
		});

		expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
			prefix: "fs/org_1/uploads/a",
			"max-keys": "2",
			marker: "fs/org_1/uploads/0",
			delimiter: "/",
		});
		expect(result).toEqual({
			objects: [
				{
					key: "a&b.txt",
					size: 3,
					etag: "e1",
					uploaded: "2025-01-01T00:00:00.000Z",
				},
			],
			delimitedPrefixes: ["dir/"],
			truncated: true,
			cursor: "dir/",
		});
	});

	it("deletes keys and ignores missing ones", async () => {
		const { calls, store } = fakeS3(() => new Response(null, { status: 404 }));
		await store.delete(["a", "b"]);
		expect(
			calls.map((call) => [call.method, call.url.pathname]).sort(),
		).toEqual([
			["DELETE", "/bucket/fs/org_1/uploads/a"],
			["DELETE", "/bucket/fs/org_1/uploads/b"],
		]);
	});

	it("adds a scheme to a bare endpoint", async () => {
		const calls: string[] = [];
		const client = createS3RequestClient(
			{
				endpoint: "localhost:9000",
				bucket: "ploy",
				region: "us-east-1",
				accessKeyId: "a",
				secretAccessKey: "b",
			},
			async (input) => {
				calls.push(input);
				return new Response(null);
			},
		);
		await client.request("HEAD", "x");
		expect(calls).toEqual(["http://localhost:9000/ploy/x"]);
	});
});
