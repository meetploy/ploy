/**
 * File Storage objects in S3-compatible storage (GCS's XML API, MinIO, S3).
 *
 * Requests are signed with SigV4 and an unsigned payload, so bodies stream
 * straight through without being hashed or buffered. Runs in workerd and Node.
 */

import {
	FsError,
	evaluateFsPreconditions,
	normalizeEtag,
	resolveFsRange,
	type FsGetResult,
	type FsListOptions,
	type FsListResult,
	type FsObjectMeta,
	type FsObjectStore,
	type FsRange,
} from "./fs-storage.js";

export interface S3StoreConfig {
	/** Custom endpoint (GCS, MinIO); AWS S3 when unset. */
	endpoint?: string;
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
}

export type S3Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Multipart part size for uploads of unknown length; bounds their memory. */
export const S3_MULTIPART_PART_SIZE = 8 * 1024 * 1024;
const DELETE_CONCURRENCY = 8;
const CUSTOM_METADATA_HEADER = "x-amz-meta-ploy-custom";

const encoder = new TextEncoder();

function utf8(value: string): Uint8Array<ArrayBuffer> {
	return encoder.encode(value);
}

function toHex(buffer: ArrayBuffer | Uint8Array): string {
	return Array.from(
		buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
}

async function sha256Hex(
	value: string | Uint8Array<ArrayBuffer>,
): Promise<string> {
	return toHex(
		await crypto.subtle.digest(
			"SHA-256",
			typeof value === "string" ? utf8(value) : value,
		),
	);
}

async function hmacRaw(
	key: Uint8Array<ArrayBuffer> | string,
	value: string,
): Promise<Uint8Array<ArrayBuffer>> {
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		typeof key === "string" ? utf8(key) : key,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return new Uint8Array(
		await crypto.subtle.sign("HMAC", cryptoKey, utf8(value)),
	);
}

/** RFC 3986 encoding as SigV4 expects it. */
function awsEncode(value: string): string {
	return encodeURIComponent(value).replace(
		/[!'()*]/g,
		(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

function base64UrlEncode(text: string): string {
	let binary = "";
	for (const byte of encoder.encode(text)) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
	const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
	const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
	return new TextDecoder().decode(
		Uint8Array.from(binary, (char) => char.charCodeAt(0)),
	);
}

function decodeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, code: string) =>
			String.fromCodePoint(Number(code)),
		)
		.replace(/&amp;/g, "&");
}

function xmlValues(xml: string, tag: string): string[] {
	const pattern = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
	return Array.from(xml.matchAll(pattern), (match) => decodeXml(match[1]));
}

async function readUpTo(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	size: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; done: boolean }> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	let done = false;
	while (total < size) {
		const result = await reader.read();
		if (result.done) {
			done = true;
			break;
		}
		chunks.push(result.value);
		total += result.value.byteLength;
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes, done };
}

export interface S3Client {
	request: (
		method: string,
		key: string | null,
		options?: {
			query?: Record<string, string>;
			headers?: Record<string, string>;
			body?: BodyInit | null;
		},
	) => Promise<Response>;
}

export function createS3RequestClient(
	config: S3StoreConfig,
	fetcher: S3Fetch,
): S3Client {
	const endpoint =
		config.endpoint && !/^[a-z]+:\/\//i.test(config.endpoint)
			? `http://${config.endpoint}`
			: config.endpoint;
	const base = endpoint
		? new URL(`${endpoint.replace(/\/+$/, "")}/${config.bucket}`)
		: new URL(`https://${config.bucket}.s3.${config.region}.amazonaws.com`);
	const basePath = base.pathname.replace(/\/+$/, "");

	return {
		async request(method, key, options = {}) {
			const now = new Date();
			const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
			const date = amzDate.slice(0, 8);
			const path =
				key === null
					? `${basePath}/`
					: `${basePath}/${key.split("/").map(awsEncode).join("/")}`;
			const query = Object.entries(options.query ?? {})
				.map(([name, value]) => [awsEncode(name), awsEncode(value)] as const)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			const queryString = query
				.map(([name, value]) => `${name}=${value}`)
				.join("&");

			const headers: Record<string, string> = {
				...options.headers,
				"x-amz-content-sha256": "UNSIGNED-PAYLOAD",
				"x-amz-date": amzDate,
			};
			const signed: Record<string, string> = { host: base.host };
			for (const [name, value] of Object.entries(headers)) {
				const lower = name.toLowerCase();
				if (lower.startsWith("x-amz-")) {
					signed[lower] = value.trim();
				}
			}
			const signedNames = Object.keys(signed).sort();
			const canonicalRequest = [
				method,
				path,
				queryString,
				signedNames.map((name) => `${name}:${signed[name]}\n`).join(""),
				signedNames.join(";"),
				"UNSIGNED-PAYLOAD",
			].join("\n");
			const scope = `${date}/${config.region}/s3/aws4_request`;
			const stringToSign = [
				"AWS4-HMAC-SHA256",
				amzDate,
				scope,
				await sha256Hex(canonicalRequest),
			].join("\n");
			let signingKey = await hmacRaw(`AWS4${config.secretAccessKey}`, date);
			for (const part of [config.region, "s3", "aws4_request"]) {
				signingKey = await hmacRaw(signingKey, part);
			}
			const signature = toHex(await hmacRaw(signingKey, stringToSign));
			headers.Authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signedNames.join(";")}, Signature=${signature}`;

			const body = options.body ?? null;
			return await fetcher(
				`${base.protocol}//${base.host}${path}${queryString ? `?${queryString}` : ""}`,
				{
					method,
					headers,
					body,
					...(body instanceof ReadableStream ? { duplex: "half" } : {}),
				} as RequestInit,
			);
		},
	};
}

async function s3Error(operation: string, response: Response): Promise<never> {
	const text = await response.text().catch(() => "");
	const code = xmlValues(text, "Code")[0];
	throw new Error(
		`Object storage ${operation} failed (${response.status}${code ? ` ${code}` : ""})`,
	);
}

/**
 * A fixed-length body for a streaming upload. workerd sends it with a
 * Content-Length through FixedLengthStream; elsewhere (Node, in tests) the
 * stream is collected, since S3 rejects chunked uploads.
 */
async function fixedLengthBody(
	body: ReadableStream<Uint8Array>,
	size: number,
): Promise<BodyInit> {
	const FixedLength = (
		globalThis as {
			FixedLengthStream?: new (
				length: number,
			) => TransformStream<Uint8Array, Uint8Array>;
		}
	).FixedLengthStream;
	if (FixedLength) {
		return body.pipeThrough(new FixedLength(size));
	}
	return new Uint8Array(await new Response(body).arrayBuffer());
}

function metaFromHeaders(
	key: string,
	headers: Headers,
	size: number,
): FsObjectMeta {
	const custom = headers.get(CUSTOM_METADATA_HEADER);
	const meta: FsObjectMeta = {
		key,
		size,
		etag: normalizeEtag(headers.get("ETag")),
		uploaded: new Date(
			headers.get("Last-Modified") ?? Date.now(),
		).toISOString(),
		contentType: headers.get("Content-Type") ?? "application/octet-stream",
	};
	const cacheControl = headers.get("Cache-Control");
	if (cacheControl) {
		meta.cacheControl = cacheControl;
	}
	const contentDisposition = headers.get("Content-Disposition");
	if (contentDisposition) {
		meta.contentDisposition = contentDisposition;
	}
	if (custom) {
		try {
			meta.customMetadata = JSON.parse(base64UrlDecode(custom)) as Record<
				string,
				string
			>;
		} catch {
			// Written by something other than Ploy; ignore.
		}
	}
	return meta;
}

function rangeHeaderFor(range: FsRange): string {
	if ("suffix" in range) {
		return `bytes=-${range.suffix}`;
	}
	return range.length === undefined
		? `bytes=${range.offset}-`
		: `bytes=${range.offset}-${range.offset + range.length - 1}`;
}

/** One binding's objects, stored below `prefix` (`fs/<org>/<name>/`). */
export function createS3FsObjectStore(
	client: S3Client,
	prefix: string,
): FsObjectStore {
	const fullKey = (key: string) => `${prefix}${key}`;

	async function head(key: string): Promise<FsObjectMeta | null> {
		const response = await client.request("HEAD", fullKey(key));
		if (response.status === 404) {
			return null;
		}
		if (!response.ok) {
			return await s3Error("head", response);
		}
		return metaFromHeaders(
			key,
			response.headers,
			Number(response.headers.get("Content-Length") ?? 0),
		);
	}

	async function putBytes(
		key: string,
		body: BodyInit,
		size: number,
		headers: Record<string, string>,
	): Promise<string> {
		const response = await client.request("PUT", fullKey(key), {
			headers: { ...headers, "Content-Length": String(size) },
			body,
		});
		if (!response.ok) {
			return await s3Error("put", response);
		}
		await response.body?.cancel();
		return normalizeEtag(response.headers.get("ETag"));
	}

	async function putMultipart(
		key: string,
		first: Uint8Array<ArrayBuffer>,
		reader: ReadableStreamDefaultReader<Uint8Array>,
		headers: Record<string, string>,
	): Promise<{ etag: string; size: number }> {
		const created = await client.request("POST", fullKey(key), {
			query: { uploads: "" },
			headers,
		});
		if (!created.ok) {
			return await s3Error("create multipart upload", created);
		}
		const uploadId = xmlValues(await created.text(), "UploadId")[0];
		if (!uploadId) {
			throw new Error("Object storage did not return an upload ID");
		}
		const parts: Array<{ number: number; etag: string }> = [];
		let size = 0;
		try {
			let part = first;
			let done = false;
			while (part.byteLength > 0) {
				const number = parts.length + 1;
				const uploaded = await client.request("PUT", fullKey(key), {
					query: { partNumber: String(number), uploadId },
					headers: { "Content-Length": String(part.byteLength) },
					body: part,
				});
				if (!uploaded.ok) {
					return await s3Error("upload part", uploaded);
				}
				await uploaded.body?.cancel();
				parts.push({ number, etag: uploaded.headers.get("ETag") ?? "" });
				size += part.byteLength;
				if (done) {
					break;
				}
				const next = await readUpTo(reader, S3_MULTIPART_PART_SIZE);
				part = next.bytes;
				done = next.done;
			}
			const completed = await client.request("POST", fullKey(key), {
				query: { uploadId },
				headers: { "Content-Type": "application/xml" },
				body: `<CompleteMultipartUpload>${parts
					.map(
						(part) =>
							`<Part><PartNumber>${part.number}</PartNumber><ETag>${part.etag}</ETag></Part>`,
					)
					.join("")}</CompleteMultipartUpload>`,
			});
			const text = await completed.text();
			if (!completed.ok || text.includes("<Error>")) {
				throw new Error(
					`Object storage complete multipart upload failed (${completed.status})`,
				);
			}
			return { etag: normalizeEtag(xmlValues(text, "ETag")[0]), size };
		} catch (error) {
			await client
				.request("DELETE", fullKey(key), { query: { uploadId } })
				.then((response) => response.body?.cancel())
				.catch(() => undefined);
			throw error;
		}
	}

	return {
		async put(key, body, options) {
			if (options.ifNoneMatch === "*" && (await head(key))) {
				if (body instanceof ReadableStream) {
					await body.cancel();
				}
				return null;
			}
			const headers: Record<string, string> = {
				"Content-Type": options.httpMetadata.contentType,
			};
			if (options.httpMetadata.cacheControl) {
				headers["Cache-Control"] = options.httpMetadata.cacheControl;
			}
			if (options.httpMetadata.contentDisposition) {
				headers["Content-Disposition"] =
					options.httpMetadata.contentDisposition;
			}
			if (options.customMetadata) {
				headers[CUSTOM_METADATA_HEADER] = base64UrlEncode(
					JSON.stringify(options.customMetadata),
				);
			}

			let etag: string;
			let size: number;
			if (body instanceof Uint8Array) {
				size = body.byteLength;
				etag = await putBytes(
					key,
					body as Uint8Array<ArrayBuffer>,
					size,
					headers,
				);
			} else if (options.size !== undefined) {
				size = options.size;
				etag = await putBytes(
					key,
					await fixedLengthBody(body, size),
					size,
					headers,
				);
			} else {
				const reader = body.getReader();
				const first = await readUpTo(reader, S3_MULTIPART_PART_SIZE);
				if (first.done) {
					size = first.bytes.byteLength;
					etag = await putBytes(key, first.bytes, size, headers);
				} else {
					({ etag, size } = await putMultipart(
						key,
						first.bytes,
						reader,
						headers,
					));
				}
			}

			return {
				key,
				size,
				etag,
				uploaded: new Date().toISOString(),
				...options.httpMetadata,
				...(options.customMetadata
					? { customMetadata: options.customMetadata }
					: {}),
			};
		},

		async get(key, options = {}) {
			const headers: Record<string, string> = {};
			if (options.range) {
				headers.Range = rangeHeaderFor(options.range);
			}
			if (options.ifNoneMatch) {
				headers["If-None-Match"] = options.ifNoneMatch;
			}
			if (options.ifMatch) {
				headers["If-Match"] = options.ifMatch;
			}
			const response = await client.request("GET", fullKey(key), { headers });
			if (response.status === 404) {
				await response.body?.cancel();
				return null;
			}
			if (response.status === 304 || response.status === 412) {
				await response.body?.cancel();
				const meta = await head(key);
				return meta ? { meta, status: response.status, body: null } : null;
			}
			if (response.status === 416) {
				await response.body?.cancel();
				throw new FsError(416, "Range not satisfiable", "invalid_range");
			}
			if (!response.ok) {
				return await s3Error("get", response);
			}
			const contentRange = response.headers.get("Content-Range");
			const total = contentRange
				? Number(contentRange.split("/")[1])
				: Number(response.headers.get("Content-Length") ?? 0);
			const meta = metaFromHeaders(key, response.headers, total);
			const result: FsGetResult = {
				meta,
				status: response.status === 206 ? 206 : 200,
				body: response.body,
			};
			if (response.status === 206 && contentRange) {
				const match = /bytes (\d+)-(\d+)\//.exec(contentRange);
				if (match) {
					result.range = {
						offset: Number(match[1]),
						length: Number(match[2]) - Number(match[1]) + 1,
					};
				}
			} else if (options.range) {
				result.range = resolveFsRange(options.range, total);
			}
			const precondition = evaluateFsPreconditions(meta.etag, options);
			if (precondition !== 200) {
				await response.body?.cancel();
				return { meta, status: precondition, body: null };
			}
			return result;
		},

		head,

		async delete(keys) {
			const queue = [...keys];
			await Promise.all(
				Array.from(
					{ length: Math.min(DELETE_CONCURRENCY, queue.length) },
					async () => {
						for (
							let key = queue.shift();
							key !== undefined;
							key = queue.shift()
						) {
							const response = await client.request("DELETE", fullKey(key));
							if (!response.ok && response.status !== 404) {
								await s3Error("delete", response);
							}
							await response.body?.cancel();
						}
					},
				),
			);
		},

		async list(options: FsListOptions): Promise<FsListResult> {
			const query: Record<string, string> = {
				prefix: `${prefix}${options.prefix ?? ""}`,
				"max-keys": String(options.limit),
			};
			if (options.cursor) {
				query.marker = `${prefix}${options.cursor}`;
			}
			if (options.delimiter) {
				query.delimiter = options.delimiter;
			}
			const response = await client.request("GET", null, { query });
			if (!response.ok) {
				return await s3Error("list", response);
			}
			const xml = await response.text();
			const objects = Array.from(
				xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g),
				(match) => {
					const entry = match[1];
					return {
						key: xmlValues(entry, "Key")[0].slice(prefix.length),
						size: Number(xmlValues(entry, "Size")[0] ?? 0),
						etag: normalizeEtag(xmlValues(entry, "ETag")[0]),
						uploaded: new Date(
							xmlValues(entry, "LastModified")[0] ?? Date.now(),
						).toISOString(),
					};
				},
			);
			const delimitedPrefixes = Array.from(
				xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g),
				(match) => xmlValues(match[1], "Prefix")[0].slice(prefix.length),
			);
			const truncated = xmlValues(xml, "IsTruncated")[0] === "true";
			const last = [
				...objects.map((object) => object.key),
				...delimitedPrefixes,
			]
				.sort()
				.pop();
			const nextMarker = xmlValues(xml, "NextMarker")[0];
			return {
				objects,
				delimitedPrefixes,
				truncated,
				...(truncated
					? {
							cursor: nextMarker ? nextMarker.slice(prefix.length) : last,
						}
					: {}),
			};
		},
	};
}

/** Where a binding's objects live in the shared bucket. */
export function fsObjectPrefix(organizationId: string, fsName: string): string {
	return `fs/${organizationId}/${fsName}/`;
}
