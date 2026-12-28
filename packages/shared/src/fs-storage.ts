/**
 * Server side of File Storage, shared by the production handler (backed by
 * S3-compatible object storage) and the local emulator (backed by files on
 * disk): key rules, size limits, the binding protocol, and signed URLs.
 *
 * Runs in workerd and Node: Web APIs only.
 */

import { getPloyTokenSecret } from "./ai-token.js";

export const FS_DEFAULT_MAX_OBJECT_SIZE = 100 * 1024 * 1024;
export const FS_PLATFORM_MAX_OBJECT_SIZE = 5 * 1024 * 1024 * 1024;
export const FS_MAX_KEY_BYTES = 1024;
export const FS_MAX_LIST_LIMIT = 1000;
export const FS_MAX_CUSTOM_METADATA_BYTES = 2048;
export const FS_SIGNED_GET_DEFAULT_EXPIRES_IN = 60 * 60;
export const FS_SIGNED_GET_MAX_EXPIRES_IN = 7 * 24 * 60 * 60;
export const FS_SIGNED_PUT_DEFAULT_EXPIRES_IN = 15 * 60;
export const FS_SIGNED_PUT_MAX_EXPIRES_IN = 60 * 60;
/** Signed URLs expire on these boundaries, so repeated calls share a URL. */
export const FS_SIGNED_URL_EXPIRY_STEP = 5 * 60;
/** Where signed URLs are served when no separate files origin is set. */
export const FS_SIGNED_URL_PATH = "/_ploy/fs";

export class FsError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly code: string,
	) {
		super(message);
		this.name = "FsError";
	}
}

// --------------------------------------------------------------------------
// Keys and limits
// --------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Object keys are stored below the binding's prefix, so they cannot reach
 * another tenant's objects whatever they contain. They are also path segments
 * of signed URLs and file names in the emulator, so reject anything a URL
 * parser or a file system would rewrite: control characters, backslashes,
 * empty, `.` and `..` segments, and leading or trailing slashes.
 */
export function validateFsKey(key: unknown): string {
	if (typeof key !== "string" || key.length === 0) {
		throw new FsError(400, "Key must be a non-empty string", "invalid_key");
	}
	if (new TextEncoder().encode(key).byteLength > FS_MAX_KEY_BYTES) {
		throw new FsError(
			400,
			`Key exceeds ${FS_MAX_KEY_BYTES} bytes`,
			"invalid_key",
		);
	}
	if (CONTROL_CHARACTERS.test(key) || key.includes("\\")) {
		throw new FsError(
			400,
			"Key must not contain control characters or backslashes",
			"invalid_key",
		);
	}
	for (const segment of key.split("/")) {
		if (segment === "" || segment === "." || segment === "..") {
			throw new FsError(
				400,
				"Key must not start or end with '/', or contain empty, '.' or '..' segments",
				"invalid_key",
			);
		}
	}
	return key;
}

const SIZE_UNITS: Record<string, number> = {
	b: 1,
	kb: 1024,
	mb: 1024 ** 2,
	gb: 1024 ** 3,
	kib: 1024,
	mib: 1024 ** 2,
	gib: 1024 ** 3,
};

/** Parses `10MB`, `512 KiB` or a byte count. Units are binary. */
export function parseByteSize(value: string | number): number {
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value) || value <= 0) {
			throw new Error(`Invalid size: ${value}`);
		}
		return value;
	}
	const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(value);
	const unit = SIZE_UNITS[(match?.[2] || "b").toLowerCase()];
	if (!match || unit === undefined) {
		throw new Error(`Invalid size: ${value}`);
	}
	const bytes = Math.floor(Number(match[1]) * unit);
	if (!Number.isSafeInteger(bytes) || bytes <= 0) {
		throw new Error(`Invalid size: ${value}`);
	}
	return bytes;
}

/** A binding's limit: its configured size, capped by the platform's. */
export function resolveFsMaxObjectSize(
	configured?: number | null,
	platformMax = FS_PLATFORM_MAX_OBJECT_SIZE,
): number {
	return Math.min(configured ?? FS_DEFAULT_MAX_OBJECT_SIZE, platformMax);
}

/**
 * Passes a body through while counting it: errors once it exceeds `maxSize`,
 * or when it ends at a length other than the declared one.
 */
export function limitFsBody(
	body: ReadableStream<Uint8Array>,
	maxSize: number,
	declaredSize?: number,
): ReadableStream<Uint8Array> {
	let total = 0;
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				total += chunk.byteLength;
				if (total > maxSize) {
					controller.error(
						new FsError(
							413,
							`Object exceeds the maximum size of ${maxSize} bytes`,
							"too_large",
						),
					);
					return;
				}
				if (declaredSize !== undefined && total > declaredSize) {
					controller.error(
						new FsError(
							400,
							"Body is longer than its declared size",
							"size_mismatch",
						),
					);
					return;
				}
				controller.enqueue(chunk);
			},
			flush(controller) {
				if (declaredSize !== undefined && total !== declaredSize) {
					controller.error(
						new FsError(
							400,
							"Body is shorter than its declared size",
							"size_mismatch",
						),
					);
				}
			},
		}),
	);
}

// --------------------------------------------------------------------------
// Object stores
// --------------------------------------------------------------------------

export interface FsHttpMetadata {
	contentType: string;
	cacheControl?: string;
	contentDisposition?: string;
}

export interface FsObjectMeta extends FsHttpMetadata {
	key: string;
	size: number;
	etag: string;
	uploaded: string;
	customMetadata?: Record<string, string>;
}

export type FsRange = { offset: number; length?: number } | { suffix: number };

export interface FsGetResult {
	meta: FsObjectMeta;
	/** 304 when `ifNoneMatch` matched, 412 when `ifMatch` did not. */
	status: 200 | 206 | 304 | 412;
	body: ReadableStream<Uint8Array> | null;
	range?: { offset: number; length: number };
}

export interface FsListOptions {
	prefix?: string;
	limit: number;
	cursor?: string;
	delimiter?: string;
}

/** Listings carry no HTTP metadata; head() an object for its content type. */
export type FsListedObject = Pick<
	FsObjectMeta,
	"key" | "size" | "etag" | "uploaded"
>;

export interface FsListResult {
	objects: FsListedObject[];
	delimitedPrefixes: string[];
	truncated: boolean;
	cursor?: string;
}

/** One binding's objects; keys are relative to the binding. */
export interface FsObjectStore {
	put: (
		key: string,
		body: ReadableStream<Uint8Array> | Uint8Array,
		options: {
			size?: number;
			httpMetadata: FsHttpMetadata;
			customMetadata?: Record<string, string>;
			/** `*` stores only when the key is free; returns null otherwise. */
			ifNoneMatch?: string;
		},
	) => Promise<FsObjectMeta | null>;
	get: (
		key: string,
		options?: { range?: FsRange; ifNoneMatch?: string; ifMatch?: string },
	) => Promise<FsGetResult | null>;
	head: (key: string) => Promise<FsObjectMeta | null>;
	delete: (keys: string[]) => Promise<void>;
	list: (options: FsListOptions) => Promise<FsListResult>;
}

export function normalizeEtag(etag: string | null | undefined): string {
	return (etag ?? "").replace(/^W\//, "").replace(/^"|"$/g, "");
}

function etagMatches(header: string, etag: string): boolean {
	return header
		.split(",")
		.map((value) => value.trim())
		.some((value) => value === "*" || normalizeEtag(value) === etag);
}

/** Whether `If-None-Match` / `If-Match` let the stored object through. */
export function evaluateFsPreconditions(
	etag: string,
	options: { ifNoneMatch?: string; ifMatch?: string },
): 200 | 304 | 412 {
	if (options.ifMatch && !etagMatches(options.ifMatch, etag)) {
		return 412;
	}
	if (options.ifNoneMatch && etagMatches(options.ifNoneMatch, etag)) {
		return 304;
	}
	return 200;
}

/** Parses a single-range `Range` header; multiple ranges are not served. */
export function parseFsRangeHeader(header: string | null): FsRange | undefined {
	if (!header) {
		return undefined;
	}
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match || (match[1] === "" && match[2] === "")) {
		throw new FsError(416, "Unsupported Range header", "invalid_range");
	}
	if (match[1] === "") {
		return { suffix: Number(match[2]) };
	}
	const offset = Number(match[1]);
	if (match[2] === "") {
		return { offset };
	}
	const end = Number(match[2]);
	if (end < offset) {
		throw new FsError(416, "Unsupported Range header", "invalid_range");
	}
	return { offset, length: end - offset + 1 };
}

/** The byte span a range selects in an object of `size` bytes. */
export function resolveFsRange(
	range: FsRange,
	size: number,
): { offset: number; length: number } {
	if ("suffix" in range) {
		const length = Math.min(range.suffix, size);
		return { offset: size - length, length };
	}
	if (range.offset >= size && size > 0) {
		throw new FsError(416, "Range not satisfiable", "invalid_range");
	}
	const length = Math.min(
		range.length ?? size - range.offset,
		size - range.offset,
	);
	return { offset: range.offset, length: Math.max(0, length) };
}

// --------------------------------------------------------------------------
// Wire format between the binding and the storage service
// --------------------------------------------------------------------------

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
	const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
	const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function encodeFsJsonHeader(value: unknown): string {
	return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

export function decodeFsJsonHeader(value: string): unknown {
	return JSON.parse(new TextDecoder().decode(base64UrlDecode(value)));
}

export function validateFsCustomMetadata(
	value: unknown,
): Record<string, string> | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (
		typeof value !== "object" ||
		value === null ||
		Array.isArray(value) ||
		Object.values(value).some((entry) => typeof entry !== "string")
	) {
		throw new FsError(
			400,
			"customMetadata must map strings to strings",
			"invalid_metadata",
		);
	}
	if (
		new TextEncoder().encode(JSON.stringify(value)).byteLength >
		FS_MAX_CUSTOM_METADATA_BYTES
	) {
		throw new FsError(
			400,
			`customMetadata exceeds ${FS_MAX_CUSTOM_METADATA_BYTES} bytes`,
			"invalid_metadata",
		);
	}
	return value as Record<string, string>;
}

function headerValue(value: string | null, name: string): string | undefined {
	if (!value) {
		return undefined;
	}
	if (value.length > 1024 || CONTROL_CHARACTERS.test(value)) {
		throw new FsError(400, `Invalid ${name}`, "invalid_metadata");
	}
	return value;
}

function jsonResponse(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			...headers,
		},
	});
}

export function fsErrorResponse(
	error: unknown,
	headers: Record<string, string> = {},
): Response {
	if (error instanceof FsError) {
		return jsonResponse(
			{ success: false, error: error.message, code: error.code },
			error.status,
			headers,
		);
	}
	throw error;
}

export interface FsSignRequest {
	key: string;
	method: "GET" | "PUT";
	expiresIn: number;
	contentType?: string;
	maxSize: number;
	contentDisposition: "attachment" | "inline";
	filename?: string;
	/** PUT: replace an existing object; by default the upload must create it. */
	overwrite: boolean;
	/**
	 * Origin of the request that asked for the URL, the base when there is no
	 * files origin. The URL is bound to this host, and served there only for
	 * the storage's own organization.
	 */
	origin?: string;
}

export interface FsServiceContext {
	store: FsObjectStore;
	maxObjectSize: number;
	/** Path the binding's endpoint maps to, ending in "/". */
	basePath: string;
	sign: (request: FsSignRequest) => Promise<{ url: string; expiresAt: Date }>;
}

async function readJsonBody(
	request: Request,
): Promise<Record<string, unknown>> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		throw new FsError(400, "Request body must be JSON", "invalid_request");
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new FsError(
			400,
			"Request body must be a JSON object",
			"invalid_request",
		);
	}
	return body as Record<string, unknown>;
}

function parseSignRequest(
	body: Record<string, unknown>,
	maxObjectSize: number,
	origin: string | undefined,
): FsSignRequest {
	const key = validateFsKey(body.key);
	const method = body.method ?? "GET";
	if (body.overwrite !== undefined && typeof body.overwrite !== "boolean") {
		throw new FsError(400, "overwrite must be a boolean", "invalid_request");
	}
	if (method !== "GET" && method !== "PUT") {
		throw new FsError(400, "method must be GET or PUT", "invalid_request");
	}
	const maxExpiresIn =
		method === "PUT"
			? FS_SIGNED_PUT_MAX_EXPIRES_IN
			: FS_SIGNED_GET_MAX_EXPIRES_IN;
	const expiresIn =
		body.expiresIn ??
		(method === "PUT"
			? FS_SIGNED_PUT_DEFAULT_EXPIRES_IN
			: FS_SIGNED_GET_DEFAULT_EXPIRES_IN);
	if (
		typeof expiresIn !== "number" ||
		!Number.isFinite(expiresIn) ||
		expiresIn <= 0 ||
		expiresIn > maxExpiresIn
	) {
		throw new FsError(
			400,
			`expiresIn must be between 1 and ${maxExpiresIn} seconds for ${method}`,
			"invalid_request",
		);
	}
	const maxSize = body.maxSize ?? maxObjectSize;
	if (
		typeof maxSize !== "number" ||
		!Number.isSafeInteger(maxSize) ||
		maxSize <= 0
	) {
		throw new FsError(
			400,
			"maxSize must be a positive integer",
			"invalid_request",
		);
	}
	const contentDisposition = body.contentDisposition ?? "attachment";
	if (contentDisposition !== "attachment" && contentDisposition !== "inline") {
		throw new FsError(
			400,
			"contentDisposition must be attachment or inline",
			"invalid_request",
		);
	}
	const contentType =
		body.contentType === undefined
			? undefined
			: headerValue(
					typeof body.contentType === "string" ? body.contentType : null,
					"contentType",
				);
	const filename =
		body.filename === undefined
			? undefined
			: headerValue(
					typeof body.filename === "string" ? body.filename : null,
					"filename",
				);
	return {
		key,
		method,
		expiresIn,
		contentType,
		maxSize: Math.min(maxSize, maxObjectSize),
		contentDisposition,
		filename,
		overwrite: body.overwrite === true,
		origin,
	};
}

function objectHeaders(meta: FsObjectMeta): Record<string, string> {
	return { "X-Ploy-Object": encodeFsJsonHeader(meta) };
}

/**
 * Serves the File Storage binding's protocol for one binding:
 * `PUT|GET|HEAD objects/<key>`, `POST delete`, `GET list`, `POST sign`.
 */
export async function handleFsServiceRequest(
	request: Request,
	context: FsServiceContext,
): Promise<Response> {
	try {
		const url = new URL(request.url);
		if (!url.pathname.startsWith(context.basePath)) {
			throw new FsError(404, "Unknown file storage operation", "not_found");
		}
		const operation = url.pathname.slice(context.basePath.length);

		if (operation.startsWith("objects/")) {
			let key: string;
			try {
				key = validateFsKey(
					decodeURIComponent(operation.slice("objects/".length)),
				);
			} catch (error) {
				if (error instanceof URIError) {
					throw new FsError(400, "Malformed key", "invalid_key");
				}
				throw error;
			}
			return await handleObjectRequest(request, key, context);
		}

		if (operation === "list" && request.method === "GET") {
			const limit = Number(url.searchParams.get("limit") ?? FS_MAX_LIST_LIMIT);
			if (!Number.isInteger(limit) || limit < 1 || limit > FS_MAX_LIST_LIMIT) {
				throw new FsError(
					400,
					`limit must be between 1 and ${FS_MAX_LIST_LIMIT}`,
					"invalid_request",
				);
			}
			const result = await context.store.list({
				prefix: url.searchParams.get("prefix") ?? undefined,
				limit,
				cursor: url.searchParams.get("cursor") ?? undefined,
				delimiter: url.searchParams.get("delimiter") ?? undefined,
			});
			return jsonResponse(result);
		}

		if (operation === "delete" && request.method === "POST") {
			const body = await readJsonBody(request);
			if (!Array.isArray(body.keys) || body.keys.length > FS_MAX_LIST_LIMIT) {
				throw new FsError(
					400,
					`keys must be a list of at most ${FS_MAX_LIST_LIMIT} keys`,
					"invalid_request",
				);
			}
			await context.store.delete(body.keys.map((key) => validateFsKey(key)));
			return jsonResponse({ success: true });
		}

		if (operation === "sign" && request.method === "POST") {
			const signRequest = parseSignRequest(
				await readJsonBody(request),
				context.maxObjectSize,
				request.headers.get("X-Ploy-Origin") ?? undefined,
			);
			const { url: signedUrl, expiresAt } = await context.sign(signRequest);
			return jsonResponse({
				url: signedUrl,
				method: signRequest.method,
				expiresAt: expiresAt.toISOString(),
				headers:
					signRequest.method === "PUT" && signRequest.contentType
						? { "Content-Type": signRequest.contentType }
						: {},
			});
		}

		throw new FsError(404, "Unknown file storage operation", "not_found");
	} catch (error) {
		return fsErrorResponse(error);
	}
}

async function handleObjectRequest(
	request: Request,
	key: string,
	context: FsServiceContext,
): Promise<Response> {
	if (request.method === "PUT") {
		const declared = request.headers.get("X-Ploy-Content-Length");
		const size = declared === null ? undefined : Number(declared);
		if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) {
			throw new FsError(400, "Invalid declared size", "invalid_request");
		}
		if (size !== undefined && size > context.maxObjectSize) {
			throw new FsError(
				413,
				`Object exceeds the maximum size of ${context.maxObjectSize} bytes`,
				"too_large",
			);
		}
		const customHeader = request.headers.get("X-Ploy-Custom-Metadata");
		let customMetadata: Record<string, string> | undefined;
		try {
			customMetadata = validateFsCustomMetadata(
				customHeader ? decodeFsJsonHeader(customHeader) : undefined,
			);
		} catch (error) {
			if (error instanceof FsError) {
				throw error;
			}
			throw new FsError(400, "Invalid custom metadata", "invalid_metadata");
		}
		const body = limitFsBody(
			request.body ?? new Response(new Uint8Array(0)).body!,
			context.maxObjectSize,
			size,
		);
		const meta = await context.store.put(key, body, {
			size,
			httpMetadata: {
				contentType:
					headerValue(request.headers.get("Content-Type"), "contentType") ??
					"application/octet-stream",
				cacheControl: headerValue(
					request.headers.get("X-Ploy-Cache-Control"),
					"cacheControl",
				),
				contentDisposition: headerValue(
					request.headers.get("X-Ploy-Content-Disposition"),
					"contentDisposition",
				),
			},
			customMetadata,
			ifNoneMatch: request.headers.get("X-Ploy-If-None-Match") ?? undefined,
		});
		if (!meta) {
			return jsonResponse(
				{ success: false, error: "Precondition failed", code: "precondition" },
				412,
			);
		}
		return jsonResponse({ success: true, object: meta });
	}

	if (request.method === "HEAD") {
		const meta = await context.store.head(key);
		return meta
			? new Response(null, { headers: objectHeaders(meta) })
			: new Response(null, { status: 404 });
	}

	if (request.method === "GET") {
		const result = await context.store.get(key, {
			range: parseFsRangeHeader(request.headers.get("Range")),
			ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
			ifMatch: request.headers.get("If-Match") ?? undefined,
		});
		if (!result) {
			return jsonResponse(
				{ success: false, error: "Not found", code: "not_found" },
				404,
			);
		}
		const headers: Record<string, string> = {
			...objectHeaders(result.meta),
			"Content-Type": result.meta.contentType,
		};
		if (result.range) {
			headers["X-Ploy-Range"] = JSON.stringify(result.range);
		}
		return new Response(result.body, {
			status: result.status === 206 ? 200 : result.status,
			headers,
		});
	}

	if (request.method === "DELETE") {
		await context.store.delete([key]);
		return jsonResponse({ success: true });
	}

	throw new FsError(405, "Method not allowed", "method_not_allowed");
}

// --------------------------------------------------------------------------
// Signed URLs
// --------------------------------------------------------------------------

export interface FsSignedUrlClaims {
	method: "GET" | "PUT";
	/** The storage's ID: a deleted and recreated storage gets a new one. */
	fsId: string;
	/** The storage's signing version; bumping it revokes its URLs. */
	version: number;
	/** Host the URL is served on; it cannot be replayed on another one. */
	host: string;
	key: string;
	/** Unix seconds. */
	expires: number;
	contentType?: string;
	maxSize?: number;
	/** PUT: replace an existing object instead of failing with 412. */
	overwrite?: boolean;
	disposition?: "attachment" | "inline";
	filename?: string;
}

/** The storage a signed URL refers to, looked up when it is served. */
export interface FsSignedStorage {
	organizationId: string;
	fsName: string;
	version: number;
	store: FsObjectStore;
}

function utf8(value: string): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(value);
}

let cachedSigningKey: { secret: string; key: Promise<CryptoKey> } | null = null;
let warnedDerivedKey = false;

async function hmac(
	key: CryptoKey,
	value: string,
): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(value)));
}

function importHmacKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		raw,
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
}

/**
 * The key signed URLs are HMACed with. `PLOY_FS_SIGNING_SECRET` when set;
 * otherwise derived from the platform token secret under its own label, so a
 * signed URL can never be replayed as another kind of token. Rotating the
 * secret revokes every outstanding URL.
 */
export function getFsSigningKey(
	secret = process.env.PLOY_FS_SIGNING_SECRET,
): Promise<CryptoKey> {
	const source = secret || `derived:${getPloyTokenSecret()}`;
	if (cachedSigningKey?.secret !== source) {
		if (!secret && !warnedDerivedKey) {
			warnedDerivedKey = true;
			// eslint-disable-next-line no-console
			console.warn(
				"[fs] PLOY_FS_SIGNING_SECRET is not set: signing File Storage URLs with a key derived from PLOY_AI_TOKEN_SECRET. Rotating that secret also revokes every signed URL.",
			);
		}
		cachedSigningKey = {
			secret: source,
			key: secret
				? importHmacKey(utf8(secret))
				: importHmacKey(utf8(getPloyTokenSecret())).then(
						async (root) =>
							await importHmacKey(await hmac(root, "ploy-fs-url-v1")),
					),
		};
	}
	return cachedSigningKey.key;
}

function canonicalClaims(claims: FsSignedUrlClaims): string {
	return [
		"PLOY-FS-URL-V2",
		claims.method,
		claims.host.toLowerCase(),
		claims.fsId,
		String(claims.version),
		claims.key,
		String(claims.expires),
		claims.contentType ?? "",
		claims.maxSize === undefined ? "" : String(claims.maxSize),
		claims.overwrite ? "overwrite" : "",
		claims.disposition ?? "",
		claims.filename ?? "",
	].join("\n");
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) {
		return false;
	}
	let difference = 0;
	for (let index = 0; index < a.length; index++) {
		difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
	}
	return difference === 0;
}

function encodeKeyPath(key: string): string {
	return key.split("/").map(encodeURIComponent).join("/");
}

/**
 * Expiry for a URL valid `expiresIn` seconds from `now`, rounded up to a
 * shared step: repeated calls return the same URL, so caches keep hitting.
 */
export function fsSignedUrlExpiry(expiresIn: number, now = Date.now()): number {
	const exact = Math.floor(now / 1000) + expiresIn;
	return (
		Math.ceil(exact / FS_SIGNED_URL_EXPIRY_STEP) * FS_SIGNED_URL_EXPIRY_STEP
	);
}

/**
 * Content types a browser can run as a document. A signed upload may only
 * store them when the URL was signed for that exact type.
 */
const ACTIVE_CONTENT_TYPES = new Set([
	"text/html",
	"application/xhtml+xml",
	"image/svg+xml",
	"text/xml",
	"application/xml",
]);

function mediaType(contentType: string): string {
	return contentType.split(";")[0].trim().toLowerCase();
}

/**
 * The claims of a URL for `request`, served under `base` (the files origin,
 * or an app origin plus {@link FS_SIGNED_URL_PATH}).
 */
export function fsSignRequestClaims(
	request: FsSignRequest,
	storage: { fsId: string; version: number },
	base: string,
	now = Date.now(),
): FsSignedUrlClaims {
	return {
		method: request.method,
		fsId: storage.fsId,
		version: storage.version,
		host: new URL(base).host,
		key: request.key,
		expires: fsSignedUrlExpiry(request.expiresIn, now),
		...(request.method === "PUT"
			? {
					contentType: request.contentType,
					maxSize: request.maxSize,
					overwrite: request.overwrite,
				}
			: {
					disposition: request.contentDisposition,
					filename: request.filename,
				}),
	};
}

export async function createFsSignedUrl(
	base: string,
	claims: FsSignedUrlClaims,
	key?: CryptoKey,
): Promise<string> {
	const url = new URL(
		`${base.replace(/\/+$/, "")}/${encodeURIComponent(claims.fsId)}/${encodeKeyPath(claims.key)}`,
	);
	if (url.host.toLowerCase() !== claims.host.toLowerCase()) {
		throw new Error("Signed URL base does not match its host claim");
	}
	const signature = toHex(
		await hmac(key ?? (await getFsSigningKey()), canonicalClaims(claims)),
	);
	url.searchParams.set("m", claims.method);
	url.searchParams.set("v", String(claims.version));
	url.searchParams.set("exp", String(claims.expires));
	if (claims.contentType) {
		url.searchParams.set("ct", claims.contentType);
	}
	if (claims.maxSize !== undefined) {
		url.searchParams.set("max", String(claims.maxSize));
	}
	if (claims.overwrite) {
		url.searchParams.set("ow", "1");
	}
	if (claims.disposition) {
		url.searchParams.set("cd", claims.disposition);
	}
	if (claims.filename) {
		url.searchParams.set("fn", claims.filename);
	}
	url.searchParams.set("sig", signature);
	return url.toString();
}

/**
 * Checks a signed URL below `basePath`, as requested on `host`, and returns
 * its claims. Throws a 403 for a bad signature and a 410 once it expired.
 */
export async function verifyFsSignedUrl(
	url: URL,
	basePath: string,
	options: { host?: string; key?: CryptoKey; now?: number } = {},
): Promise<FsSignedUrlClaims> {
	const prefix = basePath.replace(/\/+$/, "");
	if (prefix && !url.pathname.startsWith(`${prefix}/`)) {
		throw new FsError(404, "Not found", "not_found");
	}
	let segments: string[];
	try {
		segments = url.pathname
			.slice(prefix.length + 1)
			.split("/")
			.map((segment) => decodeURIComponent(segment));
	} catch {
		throw new FsError(400, "Malformed URL", "invalid_url");
	}
	if (segments.length < 2) {
		throw new FsError(404, "Not found", "not_found");
	}
	const [fsId, ...keySegments] = segments;
	const method = url.searchParams.get("m");
	const version = Number(url.searchParams.get("v"));
	const expires = Number(url.searchParams.get("exp"));
	const maxSize = url.searchParams.get("max");
	const disposition = url.searchParams.get("cd");
	const signature = url.searchParams.get("sig") ?? "";
	if (
		(method !== "GET" && method !== "PUT") ||
		!Number.isSafeInteger(version) ||
		!Number.isSafeInteger(expires) ||
		(maxSize !== null && !/^\d+$/.test(maxSize)) ||
		(disposition !== null &&
			disposition !== "attachment" &&
			disposition !== "inline")
	) {
		throw new FsError(403, "Invalid signature", "invalid_signature");
	}
	const claims: FsSignedUrlClaims = {
		method,
		fsId,
		version,
		host: options.host ?? url.host,
		key: validateFsKey(keySegments.join("/")),
		expires,
		contentType: url.searchParams.get("ct") ?? undefined,
		maxSize: maxSize === null ? undefined : Number(maxSize),
		overwrite: url.searchParams.get("ow") === "1" || undefined,
		disposition: disposition ?? undefined,
		filename: url.searchParams.get("fn") ?? undefined,
	};
	const expected = toHex(
		await hmac(
			options.key ?? (await getFsSigningKey()),
			canonicalClaims(claims),
		),
	);
	if (!timingSafeEqual(signature, expected)) {
		throw new FsError(403, "Invalid signature", "invalid_signature");
	}
	if (expires * 1000 <= (options.now ?? Date.now())) {
		throw new FsError(410, "This link has expired", "expired");
	}
	return claims;
}

const CORS_HEADERS: Record<string, string> = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Expose-Headers":
		"Content-Length, Content-Range, Content-Type, ETag, Last-Modified",
};

function contentDisposition(
	disposition: "attachment" | "inline",
	filename: string,
): string {
	const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
	return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** The smallest max-age allowed by the object's own Cache-Control, if any. */
function objectMaxAge(cacheControl: string | undefined): number | null {
	if (!cacheControl) {
		return null;
	}
	if (/\b(no-store|no-cache)\b/i.test(cacheControl)) {
		return 0;
	}
	const match = /\bmax-age=(\d+)/i.exec(cacheControl);
	return match ? Number(match[1]) : null;
}

/**
 * Response headers for a file served from a signed URL. User uploads may be
 * HTML or SVG, so the browser must never sniff or run them: `nosniff`, a
 * sandboxing CSP, and an attachment unless the URL was signed for inline
 * display. Browsers cannot render PDFs sandboxed, so an inline PDF goes
 * without the CSP, and only on the dedicated files origin.
 *
 * Caching is always private and never outlives the URL, whatever the
 * object's own Cache-Control says: a shared cache could otherwise keep
 * serving it after the URL expired or was revoked.
 */
export function fsDownloadHeaders(
	meta: FsObjectMeta,
	claims: FsSignedUrlClaims,
	options: { now?: number; filesOrigin?: boolean } = {},
): Record<string, string> {
	const remaining = Math.max(
		0,
		claims.expires - Math.floor((options.now ?? Date.now()) / 1000),
	);
	const isPdf = mediaType(meta.contentType) === "application/pdf";
	const disposition =
		claims.disposition === "inline" && (!isPdf || options.filesOrigin)
			? "inline"
			: "attachment";
	const maxAge = Math.min(
		3600,
		remaining,
		objectMaxAge(meta.cacheControl) ?? 3600,
	);
	const headers: Record<string, string> = {
		...CORS_HEADERS,
		"Content-Type": meta.contentType,
		ETag: `"${meta.etag}"`,
		"Last-Modified": new Date(meta.uploaded).toUTCString(),
		"Accept-Ranges": "bytes",
		"Content-Disposition": contentDisposition(
			disposition,
			claims.filename ?? claims.key.split("/").pop() ?? claims.key,
		),
		"X-Content-Type-Options": "nosniff",
		"Cross-Origin-Resource-Policy": "cross-origin",
		"Referrer-Policy": "no-referrer",
		"Cache-Control":
			maxAge > 0 ? `private, max-age=${maxAge}` : "private, no-cache",
	};
	if (!(isPdf && disposition === "inline" && options.filesOrigin)) {
		headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
	}
	return headers;
}

/**
 * Serves a signed URL: GET/HEAD downloads with ranges and conditional
 * requests, PUT uploads checked against the signed size and content type.
 *
 * `resolveStorage` looks the storage up by ID; a deleted storage, or one
 * whose signing version moved on, no longer serves its old URLs.
 * `organizationId` restricts URLs to one organization's storages, for the
 * fallback path on an app's own domain.
 */
export async function handleFsSignedRequest(
	request: Request,
	options: {
		basePath: string;
		host: string;
		/** `version` is the URL's; a cache older than it should refresh. */
		resolveStorage: (
			fsId: string,
			version: number,
		) => Promise<FsSignedStorage | null>;
		organizationId?: string;
		filesOrigin?: boolean;
		key?: CryptoKey;
		now?: number;
	},
): Promise<Response> {
	if (request.method === "OPTIONS") {
		return new Response(null, {
			status: 204,
			headers: {
				...CORS_HEADERS,
				"Access-Control-Allow-Methods": "GET, HEAD, PUT",
				"Access-Control-Allow-Headers":
					"Content-Type, Range, If-None-Match, If-Match",
				"Access-Control-Max-Age": "600",
				"Cache-Control": "no-store",
			},
		});
	}
	try {
		const claims = await verifyFsSignedUrl(
			new URL(request.url),
			options.basePath,
			{ host: options.host, key: options.key, now: options.now },
		);
		const allowed = claims.method === "PUT" ? ["PUT"] : ["GET", "HEAD"];
		if (!allowed.includes(request.method)) {
			throw new FsError(
				405,
				"Method not allowed for this link",
				"method_not_allowed",
			);
		}
		const storage = await options.resolveStorage(claims.fsId, claims.version);
		if (
			!storage ||
			(options.organizationId !== undefined &&
				storage.organizationId !== options.organizationId)
		) {
			throw new FsError(404, "Not found", "not_found");
		}
		if (storage.version !== claims.version) {
			throw new FsError(410, "This link has been revoked", "revoked");
		}
		const store = storage.store;

		if (request.method === "PUT") {
			const length = request.headers.get("Content-Length");
			const size = length === null ? NaN : Number(length);
			if (!Number.isSafeInteger(size) || size < 0) {
				throw new FsError(411, "Content-Length is required", "length_required");
			}
			const maxSize = claims.maxSize ?? FS_DEFAULT_MAX_OBJECT_SIZE;
			if (size > maxSize) {
				throw new FsError(
					413,
					`Upload exceeds the maximum size of ${maxSize} bytes`,
					"too_large",
				);
			}
			const contentType =
				request.headers.get("Content-Type") ?? "application/octet-stream";
			if (claims.contentType && contentType !== claims.contentType) {
				throw new FsError(
					415,
					`Content-Type must be ${claims.contentType}`,
					"invalid_content_type",
				);
			}
			if (
				!claims.contentType &&
				ACTIVE_CONTENT_TYPES.has(mediaType(contentType))
			) {
				throw new FsError(
					415,
					`Uploading ${mediaType(contentType)} requires a URL signed for that content type`,
					"invalid_content_type",
				);
			}
			const meta = await store.put(
				claims.key,
				limitFsBody(
					request.body ?? new Response(new Uint8Array(0)).body!,
					maxSize,
					size,
				),
				{
					size,
					httpMetadata: {
						contentType:
							headerValue(contentType, "contentType") ??
							"application/octet-stream",
					},
					...(claims.overwrite ? {} : { ifNoneMatch: "*" }),
				},
			);
			if (!meta) {
				throw new FsError(
					412,
					"An object already exists at this key",
					"already_exists",
				);
			}
			return jsonResponse(
				{ key: claims.key, size: meta.size, etag: meta.etag },
				200,
				CORS_HEADERS,
			);
		}

		const headersFor = (meta: FsObjectMeta) =>
			fsDownloadHeaders(meta, claims, {
				now: options.now,
				filesOrigin: options.filesOrigin,
			});

		if (request.method === "HEAD") {
			const meta = await store.head(claims.key);
			if (!meta) {
				throw new FsError(404, "Not found", "not_found");
			}
			const headers = headersFor(meta);
			const status = evaluateFsPreconditions(meta.etag, {
				ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
				ifMatch: request.headers.get("If-Match") ?? undefined,
			});
			headers["Content-Length"] = String(meta.size);
			return new Response(null, { status, headers });
		}

		const result = await store.get(claims.key, {
			range: parseFsRangeHeader(request.headers.get("Range")),
			ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
			ifMatch: request.headers.get("If-Match") ?? undefined,
		});
		if (!result) {
			throw new FsError(404, "Not found", "not_found");
		}
		const headers = headersFor(result.meta);
		if (result.status === 304 || result.status === 412) {
			await result.body?.cancel();
			return new Response(null, { status: result.status, headers });
		}
		if (result.range) {
			headers["Content-Range"] =
				`bytes ${result.range.offset}-${result.range.offset + result.range.length - 1}/${result.meta.size}`;
			headers["Content-Length"] = String(result.range.length);
		} else {
			headers["Content-Length"] = String(result.meta.size);
		}
		return new Response(result.body, { status: result.status, headers });
	} catch (error) {
		return fsErrorResponse(error, CORS_HEADERS);
	}
}
