import { createHash, randomUUID } from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import * as logger from "@/utils/logger.js";

import {
	FS_SIGNED_URL_PATH,
	FsError,
	createFsSignedUrl,
	evaluateFsPreconditions,
	fsSignedUrlExpiry,
	handleFsServiceRequest,
	handleFsSignedRequest,
	resolveFsRange,
	type FsGetResult,
	type FsListResult,
	type FsListedObject,
	type FsObjectMeta,
	type FsObjectStore,
} from "@meetploy/shared";

import type { SqliteDatabase } from "@/utils/sqlite-db.js";
import type { Context } from "hono";

/** The organization local signed URLs are issued for. */
const DEV_ORGANIZATION_ID = "dev";

interface FsEntryRow {
	key: string;
	size: number;
	content_type: string;
	created_at: number;
	etag: string | null;
	cache_control: string | null;
	content_disposition: string | null;
	custom_metadata: string | null;
}

/**
 * File Storage objects on disk: the bytes in `.ploy/fs/<name>/`, metadata in
 * the emulator database. Behaves like the deployed store, so the binding and
 * signed URLs work the same during development.
 */
export function createLocalFsObjectStore(
	db: SqliteDatabase,
	dataDir: string,
	fsName: string,
): FsObjectStore {
	const dir = join(dataDir, "fs", fsName);
	mkdirSync(dir, { recursive: true });
	const pathFor = (key: string) => join(dir, encodeURIComponent(key));

	function row(key: string): FsEntryRow | undefined {
		return db
			.prepare(
				`SELECT key, size, content_type, created_at, etag, cache_control, content_disposition, custom_metadata FROM fs_entries WHERE fs_name = ? AND key = ?`,
			)
			.get(fsName, key) as FsEntryRow | undefined;
	}

	function etagOf(entry: FsEntryRow): string {
		if (entry.etag) {
			return entry.etag;
		}
		// Written before etags were recorded.
		const path = pathFor(entry.key);
		const etag = existsSync(path)
			? createHash("md5").update(readFileSync(path)).digest("hex")
			: "";
		db.prepare(
			`UPDATE fs_entries SET etag = ? WHERE fs_name = ? AND key = ?`,
		).run(etag, fsName, entry.key);
		return etag;
	}

	function toMeta(entry: FsEntryRow): FsObjectMeta {
		const meta: FsObjectMeta = {
			key: entry.key,
			size: entry.size,
			etag: etagOf(entry),
			uploaded: new Date(entry.created_at * 1000).toISOString(),
			contentType: entry.content_type,
		};
		if (entry.cache_control) {
			meta.cacheControl = entry.cache_control;
		}
		if (entry.content_disposition) {
			meta.contentDisposition = entry.content_disposition;
		}
		if (entry.custom_metadata) {
			meta.customMetadata = JSON.parse(entry.custom_metadata) as Record<
				string,
				string
			>;
		}
		return meta;
	}

	function head(key: string): Promise<FsObjectMeta | null> {
		const entry = row(key);
		return Promise.resolve(
			entry && existsSync(pathFor(key)) ? toMeta(entry) : null,
		);
	}

	return {
		async put(key, body, options) {
			if (options.ifNoneMatch === "*" && (await head(key))) {
				if (body instanceof ReadableStream) {
					await body.cancel();
				}
				return null;
			}
			const hash = createHash("md5");
			let size = 0;
			const temp = join(dir, `.upload-${randomUUID()}`);
			try {
				await pipeline(
					body instanceof Uint8Array
						? Readable.from([body])
						: Readable.fromWeb(body as never),
					new Transform({
						transform(chunk: Buffer, _encoding, callback) {
							hash.update(chunk);
							size += chunk.byteLength;
							callback(null, chunk);
						},
					}),
					createWriteStream(temp),
				);
			} catch (error) {
				rmSync(temp, { force: true });
				throw error;
			}
			renameSync(temp, pathFor(key));
			const etag = hash.digest("hex");
			const now = Math.floor(Date.now() / 1000);
			db.prepare(
				`INSERT OR REPLACE INTO fs_entries (fs_name, key, content_type, size, created_at, etag, cache_control, content_disposition, custom_metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				fsName,
				key,
				options.httpMetadata.contentType,
				size,
				now,
				etag,
				options.httpMetadata.cacheControl ?? null,
				options.httpMetadata.contentDisposition ?? null,
				options.customMetadata ? JSON.stringify(options.customMetadata) : null,
			);
			return {
				key,
				size,
				etag,
				uploaded: new Date(now * 1000).toISOString(),
				...options.httpMetadata,
				...(options.customMetadata
					? { customMetadata: options.customMetadata }
					: {}),
			};
		},

		async get(key, options = {}) {
			const meta = await head(key);
			if (!meta) {
				return null;
			}
			const status = evaluateFsPreconditions(meta.etag, options);
			if (status !== 200) {
				return { meta, status, body: null };
			}
			const range = options.range
				? resolveFsRange(options.range, meta.size)
				: undefined;
			const stream =
				range && range.length === 0
					? Readable.from([])
					: createReadStream(
							pathFor(key),
							range
								? { start: range.offset, end: range.offset + range.length - 1 }
								: {},
						);
			const result: FsGetResult = {
				meta,
				status: range ? 206 : 200,
				body: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
			};
			if (range) {
				result.range = range;
			}
			return result;
		},

		head,

		async delete(keys) {
			for (const key of keys) {
				db.prepare(`DELETE FROM fs_entries WHERE fs_name = ? AND key = ?`).run(
					fsName,
					key,
				);
				const path = pathFor(key);
				if (existsSync(path)) {
					unlinkSync(path);
				}
			}
		},

		async list(options): Promise<FsListResult> {
			const prefix = options.prefix ?? "";
			const cursor = options.cursor ?? "";
			const rows = db
				.prepare(
					`SELECT key, size, etag, created_at, content_type, cache_control, content_disposition, custom_metadata FROM fs_entries WHERE fs_name = ? AND substr(key, 1, length(?)) = ? AND key > ? ORDER BY key ASC`,
				)
				.all(fsName, prefix, prefix, cursor) as FsEntryRow[];
			const objects: FsListedObject[] = [];
			const delimitedPrefixes: string[] = [];
			let last: string | undefined;
			let truncated = false;
			for (const entry of rows) {
				if (
					options.delimiter &&
					cursor.endsWith(options.delimiter) &&
					entry.key.startsWith(cursor)
				) {
					continue;
				}
				const rest = entry.key.slice(prefix.length);
				const index = options.delimiter ? rest.indexOf(options.delimiter) : -1;
				if (index >= 0) {
					const group =
						prefix + rest.slice(0, index + options.delimiter!.length);
					if (delimitedPrefixes.includes(group)) {
						continue;
					}
					if (objects.length + delimitedPrefixes.length >= options.limit) {
						truncated = true;
						break;
					}
					delimitedPrefixes.push(group);
					last = group;
					continue;
				}
				if (objects.length + delimitedPrefixes.length >= options.limit) {
					truncated = true;
					break;
				}
				const meta = toMeta(entry);
				objects.push({
					key: meta.key,
					size: meta.size,
					etag: meta.etag,
					uploaded: meta.uploaded,
				});
				last = entry.key;
			}
			return {
				objects,
				delimitedPrefixes,
				truncated,
				...(truncated && last ? { cursor: last } : {}),
			};
		},
	};
}

/**
 * Routes for File Storage bindings (`/fs/<name>/...`) and the signed URLs
 * they hand out (`/_ploy/fs/...`), served from the emulator's own origin,
 * a separate origin like the files origin in production.
 */
export function createFsRoutes(
	db: SqliteDatabase,
	dataDir: string,
	maxObjectSizes: Map<string, number>,
) {
	const stores = new Map<string, FsObjectStore>();
	const storeFor = (fsName: string) => {
		if (!maxObjectSizes.has(fsName)) {
			throw new FsError(404, "Unknown file storage", "not_found");
		}
		let store = stores.get(fsName);
		if (!store) {
			store = createLocalFsObjectStore(db, dataDir, fsName);
			stores.set(fsName, store);
		}
		return store;
	};

	const bindingHandler = async (c: Context) => {
		const fsName = c.req.param("fsName") ?? "";
		const maxObjectSize = maxObjectSizes.get(fsName);
		if (maxObjectSize === undefined) {
			return c.json({ error: `Unknown file storage ${fsName}` }, 404);
		}
		const origin = new URL(c.req.url).origin;
		try {
			return await handleFsServiceRequest(c.req.raw, {
				store: storeFor(fsName),
				maxObjectSize,
				basePath: `/fs/${encodeURIComponent(fsName)}/`,
				sign: async (sign) => {
					const expires = fsSignedUrlExpiry(sign.expiresIn);
					const url = await createFsSignedUrl(
						`${origin}${FS_SIGNED_URL_PATH}`,
						{
							method: sign.method,
							organizationId: DEV_ORGANIZATION_ID,
							fsName,
							key: sign.key,
							expires,
							...(sign.method === "PUT"
								? { contentType: sign.contentType, maxSize: sign.maxSize }
								: {
										disposition: sign.contentDisposition,
										filename: sign.filename,
									}),
						},
					);
					return { url, expiresAt: new Date(expires * 1000) };
				},
			});
		} catch (err) {
			logger.error(
				`[fs-service] ${c.req.method} ${new URL(c.req.url).pathname} failed: ${err instanceof Error ? err.message : String(err)}`,
			);
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	};

	const signedHandler = async (c: Context) => {
		try {
			return await handleFsSignedRequest(c.req.raw, {
				basePath: FS_SIGNED_URL_PATH,
				resolveStore: (organizationId, fsName) => {
					if (organizationId !== DEV_ORGANIZATION_ID) {
						throw new FsError(404, "Not found", "not_found");
					}
					return storeFor(fsName);
				},
			});
		} catch (err) {
			return c.json(
				{ error: err instanceof Error ? err.message : String(err) },
				500,
			);
		}
	};

	return { bindingHandler, signedHandler, storeFor };
}
