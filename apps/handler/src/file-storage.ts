// File Storage on the trusted side of the handler.
//
// Workers reach their bindings through the `fs` PloyScopedService loopback,
// whose props pin the organization and storages that deployment may use; the
// handler streams bodies straight between the isolate and object storage, so
// neither the broker nor the handler holds a whole file. Signed URLs are
// served here too, on a separate files origin when one is configured.

import {
	FS_SIGNED_URL_PATH,
	FsError,
	createFsSignedUrl,
	createS3FsObjectStore,
	createS3RequestClient,
	fsObjectPrefix,
	fsSignRequestClaims,
	REQUEST_LOGS_HEADER,
	handleFsServiceRequest,
	handleFsSignedRequest,
	type FsObjectStore,
	type FsSignRequest,
	type FsSignedStorage,
} from "@meetploy/shared";

import { getS3Config, type S3EnvBindings } from "./load.js";
import { report } from "./report.js";

export interface FsStorageScope {
	fsId: string;
	fsName: string;
	maxObjectSize: number;
}

export interface FsScope {
	organizationId: string;
	storages: FsStorageScope[];
}

export interface FileStorageEnv extends S3EnvBindings {
	/** Separate origin serving signed URLs, e.g. https://files.example.com. */
	PLOY_FILES_ORIGIN?: string;
	/** Looks up the storage behind a signed URL. */
	internal: {
		fetch: (input: string, init?: RequestInit) => Promise<Response>;
	};
}

interface StorageRecord {
	organizationId: string;
	name: string;
	signingVersion: number;
	/** A project that uses the storage has its request logs off. */
	requestLogs?: "off";
}

/**
 * Storage lookups behind signed URLs, cached per handler instance.
 *
 * Signing always reads the current version, so a link minted right after a
 * revocation works on every instance: an instance whose cached version is
 * older than a URL's refreshes it. A revoked or deleted storage's old URLs
 * keep working on an instance that cached it until its entry expires, up to
 * this TTL after the revocation.
 */
const STORAGE_CACHE_TTL_MS = 30_000;
const STORAGE_CACHE_MAX = 1000;
const storageCache = new Map<
	string,
	{ record: StorageRecord | null; fetchedAt: number; expires: number }
>();

/** A lookup this young counts as fresh for signing. */
const STORAGE_FRESH_MS = 1000;
const inflight = new Map<string, Promise<StorageRecord | null>>();

async function fetchStorage(
	env: FileStorageEnv,
	fsId: string,
): Promise<StorageRecord | null> {
	const response = await env.internal.fetch(
		`http://internal/deployment-resolver/fs/${encodeURIComponent(fsId)}`,
	);
	let record: StorageRecord | null;
	if (response.status === 404 || response.status === 400) {
		await response.body?.cancel();
		record = null;
	} else if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`File storage lookup failed (${response.status})`);
	} else {
		record = (await response.json()) as StorageRecord;
	}
	if (storageCache.size >= STORAGE_CACHE_MAX) {
		storageCache.clear();
	}
	storageCache.set(fsId, {
		record,
		fetchedAt: Date.now(),
		expires: Date.now() + STORAGE_CACHE_TTL_MS,
	});
	return record;
}

/**
 * The storage behind `fsId`. `fresh` accepts only a lookup from the last
 * second; `minVersion` refreshes a cached version older than it. Concurrent
 * lookups of one storage share a single request.
 */
async function lookupStorage(
	env: FileStorageEnv,
	fsId: string,
	options: { fresh?: boolean; minVersion?: number } = {},
): Promise<StorageRecord | null> {
	const cached = storageCache.get(fsId);
	const now = Date.now();
	const usable =
		cached &&
		cached.expires > now &&
		(!options.fresh || now - cached.fetchedAt < STORAGE_FRESH_MS) &&
		!(
			options.minVersion !== undefined &&
			cached.record &&
			cached.record.signingVersion < options.minVersion
		);
	if (usable) {
		return cached.record;
	}
	const start = () => {
		const request = fetchStorage(env, fsId).finally(() => {
			if (inflight.get(fsId) === request) {
				inflight.delete(fsId);
			}
		});
		inflight.set(fsId, request);
		return request;
	};
	const joined = inflight.get(fsId);
	const record = await (joined ?? start());
	// A lookup that began before a newer version was minted can return the
	// old one; ask again once.
	if (
		joined &&
		options.minVersion !== undefined &&
		record &&
		record.signingVersion < options.minVersion
	) {
		return await (inflight.get(fsId) ?? start());
	}
	return record;
}

/** For tests. */
export function clearFsStorageCache(): void {
	storageCache.clear();
	inflight.clear();
}

const encode = encodeURIComponent;

export function fsRuntimePath(fsId: string): string {
	return `/runtime/fs/${encode(fsId)}/`;
}

function filesOrigin(env: FileStorageEnv): URL | null {
	if (!env.PLOY_FILES_ORIGIN) {
		return null;
	}
	try {
		return new URL(env.PLOY_FILES_ORIGIN);
	} catch {
		return null;
	}
}

function objectStore(
	env: FileStorageEnv,
	organizationId: string,
	fsName: string,
): FsObjectStore {
	const config = getS3Config(env);
	if (!config) {
		throw new FsError(503, "File storage is not configured", "not_configured");
	}
	const s3 = env.s3;
	const client = createS3RequestClient(
		{
			endpoint: config.endpoint,
			bucket: config.bucket,
			region: config.region ?? "us-east-1",
			accessKeyId: config.accessKeyId,
			secretAccessKey: config.secretAccessKey,
		},
		s3
			? async (input, init) => await s3.fetch(input, init)
			: async (input, init) => await fetch(input, init),
	);
	return createS3FsObjectStore(client, fsObjectPrefix(organizationId, fsName));
}

function failure(error: unknown): Response {
	const text = "File storage request failed";
	report("error", text, [text, error], error);
	return new Response(
		JSON.stringify({
			success: false,
			error: "File storage is temporarily unavailable",
			code: "storage_unavailable",
		}),
		{
			status: 502,
			headers: {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
			},
		},
	);
}

/** Where signed URLs point: the files origin, else the app's `/_ploy/fs`. */
function signedUrlBase(
	env: FileStorageEnv,
	origin: string | undefined,
): string {
	const files = filesOrigin(env);
	if (files) {
		return files.origin;
	}
	let app: URL | null = null;
	try {
		app = origin ? new URL(origin) : null;
	} catch {
		app = null;
	}
	if (!app || (app.protocol !== "https:" && app.protocol !== "http:")) {
		throw new FsError(500, "No origin to sign the URL for", "no_origin");
	}
	return `${app.origin}${FS_SIGNED_URL_PATH}`;
}

/** Serves a worker's File Storage binding call, pinned by `scope`. */
export async function handleFsScopedRequest(
	request: Request,
	env: FileStorageEnv,
	scope: FsScope,
): Promise<Response> {
	const pathname = new URL(request.url).pathname;
	const storage = scope.storages.find((candidate) =>
		pathname.startsWith(fsRuntimePath(candidate.fsId)),
	);
	if (!storage) {
		return new Response(
			JSON.stringify({
				success: false,
				error: "Platform service path is outside this deployment's scope",
			}),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	try {
		return await handleFsServiceRequest(request, {
			store: objectStore(env, scope.organizationId, storage.fsName),
			maxObjectSize: storage.maxObjectSize,
			basePath: fsRuntimePath(storage.fsId),
			sign: async (sign: FsSignRequest) => {
				// The signing version from the same lookup that verifies URLs, so
				// links minted right after a revocation work at once.
				const record = await lookupStorage(env, storage.fsId, {
					fresh: true,
				});
				if (!record) {
					throw new FsError(404, "File storage not found", "not_found");
				}
				const base = signedUrlBase(env, sign.origin);
				const claims = fsSignRequestClaims(
					sign,
					{ fsId: storage.fsId, version: record.signingVersion },
					base,
				);
				return {
					url: await createFsSignedUrl(base, claims),
					expiresAt: new Date(claims.expires * 1000),
				};
			},
		});
	} catch (error) {
		return failure(error);
	}
}

function resolveSignedStorage(
	env: FileStorageEnv,
	onRecord?: (record: StorageRecord | null) => void,
) {
	return async (
		fsId: string,
		version: number,
	): Promise<FsSignedStorage | null> => {
		const record = await lookupStorage(env, fsId, { minVersion: version });
		onRecord?.(record);
		return record
			? {
					organizationId: record.organizationId,
					fsName: record.name,
					version: record.signingVersion,
					store: objectStore(env, record.organizationId, record.name),
				}
			: null;
	};
}

/** Whether `host` is the dedicated files origin. */
export function isFilesOriginHost(env: FileStorageEnv, host: string): boolean {
	return filesOrigin(env)?.hostname === host;
}

/** Serves a signed URL on the files origin, for any organization. */
export async function handleFilesOriginRequest(
	request: Request,
	env: FileStorageEnv,
): Promise<Response> {
	const files = filesOrigin(env);
	if (!files) {
		return new Response("Not Found", { status: 404 });
	}
	let hidden = false;
	let response: Response;
	try {
		response = await handleFsSignedRequest(request, {
			basePath: "",
			host: files.host,
			filesOrigin: true,
			resolveStorage: resolveSignedStorage(env, (record) => {
				hidden = record?.requestLogs === "off";
			}),
		});
	} catch (error) {
		response = failure(error);
		hidden = true;
	}
	if (hidden) {
		response = new Response(response.body, response);
		response.headers.set(REQUEST_LOGS_HEADER, "off");
	}
	return response;
}

/**
 * Serves `/_ploy/fs/*` on an app's own host, the fallback when there is no
 * files origin. Only URLs signed for this host, for a storage of the
 * deployment's own organization, are served: another tenant's files can't
 * be hosted on this domain. Returns null for other paths.
 */
export async function handleAppSignedFileRequest(
	request: Request,
	env: FileStorageEnv,
	host: string,
	organizationId: string,
): Promise<Response | null> {
	const url = new URL(request.url);
	if (!url.pathname.startsWith(`${FS_SIGNED_URL_PATH}/`)) {
		return null;
	}
	try {
		return await handleFsSignedRequest(request, {
			basePath: FS_SIGNED_URL_PATH,
			host: url.port ? `${host}:${url.port}` : host,
			organizationId,
			resolveStorage: resolveSignedStorage(env),
		});
	} catch (error) {
		return failure(error);
	}
}
