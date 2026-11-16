import { describe, expect, it } from "vitest";

import { initializeFileStorage } from "./fs-binding-runtime.js";
import {
	FsError,
	createFsSignedUrl,
	evaluateFsPreconditions,
	fsSignRequestClaims,
	fsSignedUrlExpiry,
	getFsSigningKey,
	handleFsServiceRequest,
	handleFsSignedRequest,
	parseByteSize,
	resolveFsRange,
	validateFsKey,
	verifyFsSignedUrl,
	type FsObjectMeta,
	type FsObjectStore,
	type FsSignedUrlClaims,
} from "./fs-storage.js";

interface TestObject {
	key: string;
	size: number;
	etag: string;
	contentType?: string;
	customMetadata: Record<string, string>;
	range?: { offset: number; length: number };
	body?: unknown;
	arrayBuffer: () => Promise<ArrayBuffer>;
	text: () => Promise<string>;
}

interface TestBinding {
	put: (
		key: string,
		value: unknown,
		options?: Record<string, unknown>,
	) => Promise<TestObject | null>;
	get: (
		key: string,
		options?: Record<string, unknown>,
	) => Promise<TestObject | null>;
	head: (key: string) => Promise<TestObject | null>;
	delete: (keys: string | string[]) => Promise<void>;
	list: (options?: Record<string, unknown>) => Promise<{
		objects: TestObject[];
		keys: Array<{ key: string }>;
		truncated: boolean;
		cursor?: string;
	}>;
	createSignedUrl: (
		key: string,
		options?: Record<string, unknown>,
	) => Promise<{ url: string; headers: Record<string, string> }>;
}

async function md5ish(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		bytes as Uint8Array<ArrayBuffer>,
	);
	return Array.from(new Uint8Array(digest).slice(0, 8), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/** An in-memory store with the same contract as the S3 and disk stores. */
function memoryStore(): FsObjectStore & {
	objects: Map<string, { meta: FsObjectMeta; bytes: Uint8Array }>;
} {
	const objects = new Map<string, { meta: FsObjectMeta; bytes: Uint8Array }>();
	return {
		objects,
		async put(key, body, options) {
			if (options.ifNoneMatch === "*" && objects.has(key)) {
				return null;
			}
			const bytes = new Uint8Array(
				await new Response(body as BodyInit).arrayBuffer(),
			);
			const meta: FsObjectMeta = {
				key,
				size: bytes.byteLength,
				etag: await md5ish(bytes),
				uploaded: new Date(0).toISOString(),
				...options.httpMetadata,
				...(options.customMetadata
					? { customMetadata: options.customMetadata }
					: {}),
			};
			objects.set(key, { meta, bytes });
			return meta;
		},
		async get(key, options = {}) {
			const entry = objects.get(key);
			if (!entry) {
				return null;
			}
			const status = evaluateFsPreconditions(entry.meta.etag, options);
			if (status !== 200) {
				return { meta: entry.meta, status, body: null };
			}
			const range = options.range
				? resolveFsRange(options.range, entry.meta.size)
				: undefined;
			const bytes = range
				? entry.bytes.slice(range.offset, range.offset + range.length)
				: entry.bytes;
			return {
				meta: entry.meta,
				status: range ? 206 : 200,
				body: new Response(bytes as Uint8Array<ArrayBuffer>).body,
				...(range ? { range } : {}),
			};
		},
		async head(key) {
			return objects.get(key)?.meta ?? null;
		},
		async delete(keys) {
			for (const key of keys) {
				objects.delete(key);
			}
		},
		async list(options) {
			const keys = [...objects.keys()]
				.filter(
					(key) =>
						key.startsWith(options.prefix ?? "") &&
						(!options.cursor || key > options.cursor),
				)
				.sort();
			const page = keys.slice(0, options.limit);
			return {
				objects: page.map((key) => {
					const { size, etag, uploaded } = objects.get(key)!.meta;
					return { key, size, etag, uploaded };
				}),
				delimitedPrefixes: [],
				truncated: keys.length > page.length,
				...(keys.length > page.length ? { cursor: page.at(-1) } : {}),
			};
		},
	};
}

const signingKey = await crypto.subtle.importKey(
	"raw",
	new TextEncoder().encode("test-secret"),
	{ name: "HMAC", hash: "SHA-256" },
	false,
	["sign"],
);

function binding(
	store: FsObjectStore,
	options: { stringBody?: boolean; maxObjectSize?: number } = {},
): TestBinding {
	const basePath = "/fs/uploads/";
	const handle = (request: Request) =>
		handleFsServiceRequest(request, {
			store,
			maxObjectSize: options.maxObjectSize ?? 1024 * 1024,
			basePath,
			sign: async (sign) => {
				const base = "https://files.example";
				const claims = fsSignRequestClaims(
					sign,
					{ fsId: "fs_1", version: 0 },
					base,
				);
				return {
					url: await createFsSignedUrl(base, claims, signingKey),
					expiresAt: new Date(claims.expires * 1000),
				};
			},
		});
	return initializeFileStorage(
		{
			fetch: async (input, init) =>
				await handle(new Request(new URL(input, "http://fs"), init)),
		},
		"http://fs/fs/uploads/",
		{ stringBody: options.stringBody },
	) as TestBinding;
}

describe("validateFsKey", () => {
	it.each(["a.txt", "users/1/avatar.png", "ünïcødé/файл.pdf", "a b/c"])(
		"accepts %s",
		(key) => {
			expect(validateFsKey(key)).toBe(key);
		},
	);

	it.each([
		"",
		"/leading",
		"trailing/",
		"a//b",
		"../escape",
		"a/./b",
		"a/../b",
		"back\\slash",
		"nul\u0000",
		"x".repeat(1025),
	])("rejects %j", (key) => {
		expect(() => validateFsKey(key)).toThrow(FsError);
	});
});

describe("parseByteSize", () => {
	it.each([
		["10MB", 10 * 1024 * 1024],
		["512 KiB", 512 * 1024],
		["1gb", 1024 ** 3],
		[2048, 2048],
		["100", 100],
	] as const)("parses %s", (value, bytes) => {
		expect(parseByteSize(value)).toBe(bytes);
	});

	it.each(["", "ten", "-5MB", "5TB", 0])("rejects %j", (value) => {
		expect(() => parseByteSize(value)).toThrow();
	});
});

describe("signed URLs", () => {
	const claims: FsSignedUrlClaims = {
		method: "GET",
		fsId: "fs_1",
		version: 3,
		host: "app.example",
		key: "chat/ä b.png",
		expires: 2_000_000_000,
		disposition: "inline",
	};

	it("round-trips claims", async () => {
		const url = await createFsSignedUrl(
			"https://app.example/_ploy/fs",
			claims,
			signingKey,
		);
		expect(url).toContain("/_ploy/fs/fs_1/chat/%C3%A4%20b.png?");
		await expect(
			verifyFsSignedUrl(new URL(url), "/_ploy/fs", {
				key: signingKey,
				now: 1_000_000_000_000,
			}),
		).resolves.toEqual(claims);
	});

	it.each([
		[
			"the key",
			(url: URL) => (url.pathname = url.pathname.replace("chat", "other")),
		],
		[
			"the storage",
			(url: URL) => (url.pathname = url.pathname.replace("fs_1", "fs_2")),
		],
		["the host", (url: URL) => (url.host = "victim.example")],
		["the version", (url: URL) => url.searchParams.set("v", "4")],
		["the method", (url: URL) => url.searchParams.set("m", "PUT")],
		["the expiry", (url: URL) => url.searchParams.set("exp", "2000000001")],
		["the disposition", (url: URL) => url.searchParams.set("cd", "attachment")],
		["a size limit", (url: URL) => url.searchParams.set("max", "1")],
		[
			"a malformed size limit",
			(url: URL) => url.searchParams.set("max", "1e3"),
		],
		["overwriting", (url: URL) => url.searchParams.set("ow", "1")],
	])("rejects a URL with a changed %s", async (_, change) => {
		const url = new URL(
			await createFsSignedUrl(
				"https://app.example/_ploy/fs",
				claims,
				signingKey,
			),
		);
		change(url);
		await expect(
			verifyFsSignedUrl(url, "/_ploy/fs", {
				key: signingKey,
				now: 1_000_000_000_000,
			}),
		).rejects.toMatchObject({ status: 403 });
	});

	it("rejects a URL requested on another host than it was signed for", async () => {
		const url = new URL(
			await createFsSignedUrl(
				"https://app.example/_ploy/fs",
				claims,
				signingKey,
			),
		);
		await expect(
			verifyFsSignedUrl(url, "/_ploy/fs", {
				host: "victim.example",
				key: signingKey,
				now: 1_000_000_000_000,
			}),
		).rejects.toMatchObject({ status: 403 });
	});

	it("refuses to sign for another host than the base", async () => {
		await expect(
			createFsSignedUrl("https://other.example", claims, signingKey),
		).rejects.toThrow("host claim");
	});

	it("rejects a URL signed with another key", async () => {
		const url = new URL(
			await createFsSignedUrl("https://app.example", claims, signingKey),
		);
		await expect(
			verifyFsSignedUrl(url, "", { key: await getFsSigningKey("other") }),
		).rejects.toMatchObject({ status: 403 });
	});

	it("rejects an expired URL", async () => {
		const url = new URL(
			await createFsSignedUrl("https://app.example", claims, signingKey),
		);
		await expect(
			verifyFsSignedUrl(url, "", { key: signingKey, now: 2_000_000_000_000 }),
		).rejects.toMatchObject({ status: 410 });
	});

	it("rounds expiry up to a shared step", () => {
		expect(fsSignedUrlExpiry(3600, 1_000_000_000)).toBe(1_000_000 + 3600 + 200);
		expect(fsSignedUrlExpiry(3600, 1_000_100_000)).toBe(
			fsSignedUrlExpiry(3600, 1_000_000_000),
		);
	});
});

describe("File Storage binding", () => {
	it("stores and returns binary data byte for byte", async () => {
		const store = memoryStore();
		const fs = binding(store);
		const png = new Uint8Array(256).map((_, index) => index);

		const stored = await fs.put("images/logo.png", png, {
			contentType: "image/png",
			customMetadata: { owner: "u1" },
		});
		expect(stored).toMatchObject({ key: "images/logo.png", size: 256 });

		const object = (await fs.get("images/logo.png")) as TestObject;
		expect(object.contentType).toBe("image/png");
		expect(object.customMetadata).toEqual({ owner: "u1" });
		expect(new Uint8Array(await object.arrayBuffer())).toEqual(png);
	});

	it.each([
		["ArrayBuffer", () => new Uint8Array([1, 2, 255]).buffer],
		["Float32Array", () => new Float32Array([1.5])],
		["Blob", () => new Blob([new Uint8Array([1, 2, 255])])],
		["ReadableStream", () => new Response(new Uint8Array([1, 2, 255])).body],
	])("accepts a %s", async (_, value) => {
		const fs = binding(memoryStore());
		await fs.put("value", value());
		const object = (await fs.get("value")) as TestObject;
		expect(object.size).toBeGreaterThan(0);
		expect(await object.arrayBuffer()).toEqual(
			await new Response(value() as BodyInit).arrayBuffer(),
		);
	});

	it("keeps string put and text() working", async () => {
		const fs = binding(memoryStore());
		await fs.put("hello.txt", "héllo", { contentType: "text/plain" });
		const object = (await fs.get("hello.txt")) as TestObject;
		expect(await object.text()).toBe("héllo");
		expect(object.body).toBeInstanceOf(ReadableStream);
	});

	it("returns a string body for deployments built before binary support", async () => {
		const store = memoryStore();
		await binding(store).put("hello.txt", "héllo");
		const object = await binding(store, { stringBody: true }).get("hello.txt");
		expect((object as unknown as { body: string }).body).toBe("héllo");
		expect(await (object as TestObject).text()).toBe("héllo");
	});

	it("reads ranges and answers conditional reads with metadata", async () => {
		const fs = binding(memoryStore());
		const stored = await fs.put("data", "0123456789");
		const part = (await fs.get("data", {
			range: { offset: 2, length: 3 },
		})) as TestObject;
		expect(await part.text()).toBe("234");
		expect(part.range).toEqual({ offset: 2, length: 3 });

		const notModified = await fs.get("data", {
			onlyIf: { etagDoesNotMatch: stored!.etag },
		});
		expect(notModified).not.toHaveProperty("body");
		expect(notModified?.etag).toBe(stored!.etag);
	});

	it("heads, lists with a cursor, and deletes", async () => {
		const fs = binding(memoryStore());
		for (const key of ["a", "b", "c"]) {
			await fs.put(key, key);
		}
		expect(await fs.head("b")).toMatchObject({ key: "b", size: 1 });
		expect(await fs.head("missing")).toBeNull();

		const first = await fs.list({ limit: 2 });
		expect(first.objects.map((object) => object.key)).toEqual(["a", "b"]);
		expect(first.truncated).toBe(true);
		const second = await fs.list({ limit: 2, cursor: first.cursor });
		expect(second.objects.map((object) => object.key)).toEqual(["c"]);
		expect(second.truncated).toBe(false);

		await fs.delete(["a", "b"]);
		expect((await fs.list()).keys.map((entry) => entry.key)).toEqual(["c"]);
	});

	it("enforces the binding's object size", async () => {
		const fs = binding(memoryStore(), { maxObjectSize: 4 });
		await expect(fs.put("big", "12345")).rejects.toThrow(/status 413/);
		await expect(fs.put("big", new Response("12345").body)).rejects.toThrow();
	});

	it("rejects unsafe keys before calling the service", async () => {
		const fs = binding(memoryStore());
		await expect(fs.put("../x", "x")).rejects.toThrow(/status 400/);
	});

	it("stores only free keys with onlyIf etagDoesNotMatch *", async () => {
		const fs = binding(memoryStore());
		expect(
			await fs.put("once", "1", { onlyIf: { etagDoesNotMatch: "*" } }),
		).not.toBeNull();
		expect(
			await fs.put("once", "2", { onlyIf: { etagDoesNotMatch: "*" } }),
		).toBeNull();
	});
});

describe("signed URL requests", () => {
	async function setup(
		options: { organizationId?: string; filesOrigin?: boolean } = {},
	) {
		const store = memoryStore();
		const fs = binding(store, { maxObjectSize: 100 });
		let currentVersion = 0;
		const serve = (request: Request) =>
			handleFsSignedRequest(request, {
				basePath: "",
				host: new URL(request.url).host,
				organizationId: options.organizationId,
				filesOrigin: options.filesOrigin ?? true,
				resolveStorage: async (fsId) =>
					fsId === "fs_1"
						? {
								organizationId: "org",
								fsName: "uploads",
								version: currentVersion,
								store,
							}
						: null,
				key: signingKey,
			});
		const revoke = () => {
			currentVersion++;
		};
		return { store, fs, serve, revoke };
	}

	it("downloads with hardened headers, ranges and revalidation", async () => {
		const { fs, serve } = await setup();
		await fs.put("page.html", "<script>1</script>", {
			contentType: "text/html",
		});
		const { url } = await fs.createSignedUrl("page.html");

		const response = await serve(new Request(url));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("<script>1</script>");
		expect(Object.fromEntries(response.headers)).toMatchObject({
			"content-type": "text/html",
			"content-disposition": `attachment; filename="page.html"; filename*=UTF-8''page.html`,
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; sandbox",
			"access-control-allow-origin": "*",
			"accept-ranges": "bytes",
		});
		expect(response.headers.get("cache-control")).toMatch(
			/^private, max-age=\d+$/,
		);

		const partial = await serve(
			new Request(url, { headers: { Range: "bytes=0-6" } }),
		);
		expect(partial.status).toBe(206);
		expect(partial.headers.get("content-range")).toBe("bytes 0-6/18");
		expect(await partial.text()).toBe("<script");

		const cached = await serve(
			new Request(url, {
				headers: { "If-None-Match": response.headers.get("etag")! },
			}),
		);
		expect(cached.status).toBe(304);

		const write = await serve(
			new Request(url, {
				method: "PUT",
				headers: { "Content-Length": "1" },
				body: "x",
			}),
		);
		expect(write.status).toBe(405);
	});

	it("lets PDFs render inline when signed for it", async () => {
		const { fs, serve } = await setup();
		await fs.put("doc.pdf", "%PDF", { contentType: "application/pdf" });
		const { url } = await fs.createSignedUrl("doc.pdf", {
			contentDisposition: "inline",
			filename: "Report.pdf",
		});
		const response = await serve(new Request(url));
		expect(response.headers.get("content-disposition")).toBe(
			`inline; filename="Report.pdf"; filename*=UTF-8''Report.pdf`,
		);
		expect(response.headers.has("content-security-policy")).toBe(false);
	});

	it("uploads within the signed size and type", async () => {
		const { fs, serve, store } = await setup();
		const { url, headers } = await fs.createSignedUrl("upload.png", {
			method: "PUT",
			contentType: "image/png",
			maxSize: 5,
		});
		expect(headers).toEqual({ "Content-Type": "image/png" });

		const put = (body: string, contentType: string) =>
			serve(
				new Request(url, {
					method: "PUT",
					headers: {
						"Content-Type": contentType,
						"Content-Length": String(body.length),
					},
					body,
				}),
			);
		const missingLength = await serve(
			new Request(url, { method: "PUT", headers, body: "123" }),
		);
		expect(missingLength.status).toBe(411);

		const tooBig = await put("123456", "image/png");
		expect(tooBig.status).toBe(413);

		const wrongType = await put("123", "text/html");
		expect(wrongType.status).toBe(415);

		const ok = await put("123", "image/png");
		expect(ok.status).toBe(200);
		expect(store.objects.get("upload.png")?.meta.contentType).toBe("image/png");

		const read = await serve(new Request(url));
		expect(read.status).toBe(405);
	});

	it("caps signed uploads at the binding's limit", async () => {
		const { fs } = await setup();
		const { url } = await fs.createSignedUrl("upload", {
			method: "PUT",
			maxSize: 1_000_000,
		});
		expect(new URL(url).searchParams.get("max")).toBe("100");
	});

	it("rejects expiries beyond the maximum", async () => {
		const { fs } = await setup();
		await expect(
			fs.createSignedUrl("upload", { method: "PUT", expiresIn: 7200 }),
		).rejects.toThrow(/status 400/);
		await expect(
			fs.createSignedUrl("x", { expiresIn: 8 * 24 * 3600 }),
		).rejects.toThrow(/status 400/);
	});

	it("answers CORS preflights", async () => {
		const { serve } = await setup();
		const response = await serve(
			new Request("https://files.example/org/uploads/x", { method: "OPTIONS" }),
		);
		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-methods")).toBe(
			"GET, HEAD, PUT",
		);
	});
	it("creates by default, so a signed upload can't be replayed to overwrite", async () => {
		const { fs, serve } = await setup();
		const put = async (url: string) =>
			await serve(
				new Request(url, {
					method: "PUT",
					headers: { "Content-Type": "image/png", "Content-Length": "3" },
					body: "123",
				}),
			);
		const createOnly = await fs.createSignedUrl("once.png", { method: "PUT" });
		expect((await put(createOnly.url)).status).toBe(200);
		expect((await put(createOnly.url)).status).toBe(412);

		const replace = await fs.createSignedUrl("once.png", {
			method: "PUT",
			overwrite: true,
		});
		expect((await put(replace.url)).status).toBe(200);
	});

	it.each(["text/html", "image/svg+xml", "application/xhtml+xml"])(
		"rejects %s on uploads not signed for it",
		async (contentType) => {
			const { fs, serve } = await setup();
			const { url } = await fs.createSignedUrl("page", { method: "PUT" });
			const response = await serve(
				new Request(url, {
					method: "PUT",
					headers: { "Content-Type": contentType, "Content-Length": "1" },
					body: "<",
				}),
			);
			expect(response.status).toBe(415);

			const typed = await fs.createSignedUrl("typed", {
				method: "PUT",
				contentType,
			});
			const allowed = await serve(
				new Request(typed.url, {
					method: "PUT",
					headers: { "Content-Type": contentType, "Content-Length": "1" },
					body: "<",
				}),
			);
			expect(allowed.status).toBe(200);
		},
	);

	it("stops serving URLs once the storage's version moves on", async () => {
		const { fs, serve, revoke } = await setup();
		await fs.put("a.txt", "a");
		const { url } = await fs.createSignedUrl("a.txt");
		expect((await serve(new Request(url))).status).toBe(200);
		revoke();
		expect((await serve(new Request(url))).status).toBe(410);
	});

	it("serves only the given organization's storages", async () => {
		const { fs, serve } = await setup({ organizationId: "other-org" });
		await fs.put("a.txt", "a");
		const { url } = await fs.createSignedUrl("a.txt");
		expect((await serve(new Request(url))).status).toBe(404);
	});

	it("downloads inline PDFs as sandboxed attachments outside the files origin", async () => {
		const { fs, serve } = await setup({ filesOrigin: false });
		await fs.put("doc.pdf", "%PDF", { contentType: "application/pdf" });
		const { url } = await fs.createSignedUrl("doc.pdf", {
			contentDisposition: "inline",
		});
		const response = await serve(new Request(url));
		expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
		expect(response.headers.get("content-security-policy")).toBe(
			"default-src 'none'; sandbox",
		);
	});

	it("never lets caches keep a file beyond its URL", async () => {
		const { fs, serve } = await setup();
		await fs.put("a.txt", "a", {
			cacheControl: "public, max-age=31536000, immutable",
		});
		const { url } = await fs.createSignedUrl("a.txt", { expiresIn: 60 });
		const cacheControl = (await serve(new Request(url))).headers.get(
			"cache-control",
		);
		const maxAge = Number(/max-age=(\d+)/.exec(cacheControl ?? "")?.[1]);
		expect(cacheControl).toMatch(/^private, max-age=\d+$/);
		expect(maxAge).toBeLessThanOrEqual(60 + 300);
	});

	it("answers malformed JSON with a 400", async () => {
		const response = await handleFsServiceRequest(
			new Request("http://fs/fs/uploads/sign", { method: "POST", body: "{" }),
			{
				store: memoryStore(),
				maxObjectSize: 10,
				basePath: "/fs/uploads/",
				sign: async () => ({ url: "", expiresAt: new Date() }),
			},
		);
		expect(response.status).toBe(400);
	});
});
