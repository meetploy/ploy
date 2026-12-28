/**
 * The File Storage binding a worker sees as `env.<BINDING>`, shared by the
 * production handler, the local emulator and the Next.js dev handler.
 *
 * The binding speaks a small HTTP protocol to a storage service (the
 * handler's trusted loopback in production, the emulator locally): raw bodies
 * in both directions, object metadata in the `X-Ploy-Object` header, so files
 * of any type stream through without JSON or base64.
 *
 * The handler and emulator embed initializeFileStorage as source text via
 * Function.prototype.toString(), so it must stay self-contained: no imports
 * and no references to module scope, which a bundler may rename. The Next.js
 * package cannot depend on this package at runtime, so its build copies this
 * file to packages/nextjs/src/fs-binding-runtime.ts.
 */

export interface FileStorageServiceFetcher {
	fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

export interface FileStorageBindingOptions {
	/**
	 * Return `body` as a decoded string, the shape `get()` had before binary
	 * support. Only deployments built before that change get it.
	 */
	stringBody?: boolean;
	/** Origin of the current request; signed URLs fall back to it. */
	origin?: string;
}

export function initializeFileStorage(
	service: FileStorageServiceFetcher,
	endpoint: string,
	options: FileStorageBindingOptions = {},
): unknown {
	interface WireObject {
		key: string;
		size: number;
		etag: string;
		uploaded: string;
		contentType?: string;
		cacheControl?: string;
		contentDisposition?: string;
		customMetadata?: Record<string, string>;
	}

	const base = endpoint.endsWith("/") ? endpoint : `${endpoint}/`;

	function encodeBase64Url(text: string): string {
		const bytes = new TextEncoder().encode(text);
		let binary = "";
		for (let index = 0; index < bytes.length; index++) {
			binary += String.fromCharCode(bytes[index]);
		}
		return btoa(binary)
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
	}

	function decodeBase64Url(text: string): string {
		const padded = text + "=".repeat((4 - (text.length % 4)) % 4);
		const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
		const bytes = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index++) {
			bytes[index] = binary.charCodeAt(index);
		}
		return new TextDecoder().decode(bytes);
	}

	function objectUrl(key: string): string {
		if (typeof key !== "string" || key.length === 0) {
			throw new TypeError("File storage key must be a non-empty string");
		}
		return `${base}objects/${encodeURIComponent(key)}`;
	}

	async function fail(operation: string, response: Response): Promise<never> {
		let message = response.statusText || `HTTP ${response.status}`;
		try {
			const text = await response.text();
			if (text) {
				try {
					const parsed = JSON.parse(text) as { error?: unknown };
					message = typeof parsed.error === "string" ? parsed.error : text;
				} catch {
					message = text;
				}
			}
		} catch {
			// Keep the status text.
		}
		throw new Error(
			`File storage ${operation} failed (status ${response.status}): ${message}`,
		);
	}

	function readWireObject(response: Response): WireObject | null {
		const header = response.headers.get("X-Ploy-Object");
		return header ? (JSON.parse(decodeBase64Url(header)) as WireObject) : null;
	}

	function toObject(wire: WireObject) {
		const httpMetadata: Record<string, string> = {};
		if (wire.contentType) {
			httpMetadata.contentType = wire.contentType;
		}
		if (wire.cacheControl) {
			httpMetadata.cacheControl = wire.cacheControl;
		}
		if (wire.contentDisposition) {
			httpMetadata.contentDisposition = wire.contentDisposition;
		}
		return {
			key: wire.key,
			version: wire.etag,
			size: wire.size,
			etag: wire.etag,
			httpEtag: `"${wire.etag}"`,
			uploaded: new Date(wire.uploaded),
			contentType: wire.contentType,
			httpMetadata,
			customMetadata: wire.customMetadata ?? {},
			writeHttpMetadata(headers: Headers) {
				if (wire.contentType) {
					headers.set("Content-Type", wire.contentType);
				}
				if (wire.cacheControl) {
					headers.set("Cache-Control", wire.cacheControl);
				}
				if (wire.contentDisposition) {
					headers.set("Content-Disposition", wire.contentDisposition);
				}
			},
		};
	}

	async function toObjectBody(
		wire: WireObject,
		response: Response,
		range: { offset: number; length: number } | undefined,
	) {
		const object = toObject(wire);
		if (options.stringBody) {
			const bytes = new Uint8Array(await response.arrayBuffer());
			const text = new TextDecoder().decode(bytes);
			return {
				...object,
				range,
				body: text,
				bodyUsed: false,
				arrayBuffer: async () => bytes.slice().buffer,
				bytes: async () => bytes.slice(),
				text: async () => text,
				json: async () => JSON.parse(text) as unknown,
				blob: async () => new Blob([bytes], { type: wire.contentType ?? "" }),
			};
		}
		const source = new Response(response.body, {
			headers: {
				"Content-Type": wire.contentType ?? "application/octet-stream",
			},
		});
		return {
			...object,
			range,
			get body() {
				return source.body;
			},
			get bodyUsed() {
				return source.bodyUsed;
			},
			arrayBuffer: () => source.arrayBuffer(),
			bytes: async () => new Uint8Array(await source.arrayBuffer()),
			text: () => source.text(),
			json: () => source.json() as Promise<unknown>,
			blob: () => source.blob(),
		};
	}

	function bodyFor(value: unknown): {
		body: BodyInit | null;
		size?: number;
		type?: string;
	} {
		if (value === null || value === undefined) {
			return { body: new Uint8Array(0), size: 0 };
		}
		if (typeof value === "string") {
			const bytes = new TextEncoder().encode(value);
			return { body: bytes, size: bytes.byteLength };
		}
		if (value instanceof ArrayBuffer) {
			return { body: new Uint8Array(value), size: value.byteLength };
		}
		if (ArrayBuffer.isView(value)) {
			const bytes = new Uint8Array(
				value.buffer as ArrayBuffer,
				value.byteOffset,
				value.byteLength,
			);
			return { body: bytes, size: bytes.byteLength };
		}
		if (typeof Blob !== "undefined" && value instanceof Blob) {
			return { body: value.stream(), size: value.size, type: value.type };
		}
		if (
			typeof ReadableStream !== "undefined" &&
			value instanceof ReadableStream
		) {
			return { body: value };
		}
		throw new TypeError(
			"File storage put() accepts a string, ArrayBuffer, ArrayBufferView, Blob, ReadableStream or null",
		);
	}

	function rangeHeader(range: unknown): string | undefined {
		if (!range) {
			return undefined;
		}
		const value = range as {
			offset?: number;
			length?: number;
			suffix?: number;
		};
		if (typeof value.suffix === "number") {
			return `bytes=-${value.suffix}`;
		}
		const offset = value.offset ?? 0;
		return typeof value.length === "number"
			? `bytes=${offset}-${offset + value.length - 1}`
			: `bytes=${offset}-`;
	}

	return {
		async put(
			key: string,
			value: unknown,
			putOptions: {
				contentType?: string;
				cacheControl?: string;
				contentDisposition?: string;
				customMetadata?: Record<string, string>;
				httpMetadata?: {
					contentType?: string;
					cacheControl?: string;
					contentDisposition?: string;
				};
				size?: number;
				onlyIf?: { etagDoesNotMatch?: string };
			} = {},
		) {
			const { body, size, type } = bodyFor(value);
			const headers = new Headers();
			const contentType =
				putOptions.contentType ??
				putOptions.httpMetadata?.contentType ??
				(type || "application/octet-stream");
			headers.set("Content-Type", contentType);
			const cacheControl =
				putOptions.cacheControl ?? putOptions.httpMetadata?.cacheControl;
			if (cacheControl) {
				headers.set("X-Ploy-Cache-Control", cacheControl);
			}
			const contentDisposition =
				putOptions.contentDisposition ??
				putOptions.httpMetadata?.contentDisposition;
			if (contentDisposition) {
				headers.set("X-Ploy-Content-Disposition", contentDisposition);
			}
			if (putOptions.customMetadata) {
				headers.set(
					"X-Ploy-Custom-Metadata",
					encodeBase64Url(JSON.stringify(putOptions.customMetadata)),
				);
			}
			const declaredSize = size ?? putOptions.size;
			if (typeof declaredSize === "number") {
				headers.set("X-Ploy-Content-Length", String(declaredSize));
			}
			if (putOptions.onlyIf?.etagDoesNotMatch) {
				headers.set("X-Ploy-If-None-Match", putOptions.onlyIf.etagDoesNotMatch);
			}
			const response = await service.fetch(objectUrl(key), {
				method: "PUT",
				headers,
				body,
				...(body instanceof ReadableStream ? { duplex: "half" } : {}),
			} as RequestInit);
			if (response.status === 412) {
				return null;
			}
			if (!response.ok) {
				return await fail("put", response);
			}
			const result = (await response.json()) as { object: WireObject };
			return toObject(result.object);
		},

		async get(
			key: string,
			getOptions: {
				range?:
					| { offset: number; length?: number }
					| { offset?: number; length: number }
					| { suffix: number };
				onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
			} = {},
		) {
			const headers = new Headers();
			const range = rangeHeader(getOptions.range);
			if (range) {
				headers.set("Range", range);
			}
			if (getOptions.onlyIf?.etagMatches) {
				headers.set("If-Match", `"${getOptions.onlyIf.etagMatches}"`);
			}
			if (getOptions.onlyIf?.etagDoesNotMatch) {
				headers.set("If-None-Match", `"${getOptions.onlyIf.etagDoesNotMatch}"`);
			}
			const response = await service.fetch(objectUrl(key), { headers });
			if (response.status === 404) {
				await response.body?.cancel();
				return null;
			}
			if (response.status === 304 || response.status === 412) {
				await response.body?.cancel();
				const wire = readWireObject(response);
				return wire ? toObject(wire) : null;
			}
			if (!response.ok) {
				return await fail("get", response);
			}
			const wire = readWireObject(response);
			if (!wire) {
				throw new Error("File storage get failed: missing object metadata");
			}
			const rangeValue = response.headers.get("X-Ploy-Range");
			return await toObjectBody(
				wire,
				response,
				rangeValue
					? (JSON.parse(rangeValue) as { offset: number; length: number })
					: undefined,
			);
		},

		async head(key: string) {
			const response = await service.fetch(objectUrl(key), { method: "HEAD" });
			if (response.status === 404) {
				return null;
			}
			if (!response.ok) {
				return await fail("head", response);
			}
			const wire = readWireObject(response);
			return wire ? toObject(wire) : null;
		},

		async delete(keys: string | string[]) {
			const list = Array.isArray(keys) ? keys : [keys];
			for (const key of list) {
				objectUrl(key);
			}
			const response = await service.fetch(`${base}delete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ keys: list }),
			});
			if (!response.ok) {
				await fail("delete", response);
			}
		},

		async list(
			listOptions: {
				prefix?: string;
				limit?: number;
				cursor?: string;
				delimiter?: string;
			} = {},
		) {
			const params = new URLSearchParams();
			if (listOptions.prefix) {
				params.set("prefix", listOptions.prefix);
			}
			if (listOptions.limit !== undefined) {
				params.set("limit", String(listOptions.limit));
			}
			if (listOptions.cursor) {
				params.set("cursor", listOptions.cursor);
			}
			if (listOptions.delimiter) {
				params.set("delimiter", listOptions.delimiter);
			}
			const response = await service.fetch(`${base}list?${params.toString()}`);
			if (!response.ok) {
				return await fail("list", response);
			}
			const result = (await response.json()) as {
				objects: WireObject[];
				truncated: boolean;
				cursor?: string;
				delimitedPrefixes: string[];
			};
			const objects = result.objects.map((wire) => toObject(wire));
			return {
				objects,
				keys: objects.map((object) => ({
					key: object.key,
					size: object.size,
					contentType: object.contentType,
				})),
				truncated: result.truncated,
				...(result.cursor ? { cursor: result.cursor } : {}),
				delimitedPrefixes: result.delimitedPrefixes,
			};
		},

		async createSignedUrl(
			key: string,
			signOptions: {
				method?: "GET" | "PUT";
				expiresIn?: number;
				contentType?: string;
				maxSize?: number;
				contentDisposition?: "attachment" | "inline";
				filename?: string;
			} = {},
		) {
			objectUrl(key);
			const response = await service.fetch(`${base}sign`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(options.origin ? { "X-Ploy-Origin": options.origin } : {}),
				},
				body: JSON.stringify({ key, ...signOptions }),
			});
			if (!response.ok) {
				return await fail("createSignedUrl", response);
			}
			const result = (await response.json()) as {
				url: string;
				method: "GET" | "PUT";
				expiresAt: string;
				headers: Record<string, string>;
			};
			return { ...result, expiresAt: new Date(result.expiresAt) };
		},
	};
}
