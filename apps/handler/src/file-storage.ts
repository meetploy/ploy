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
	fsSignedUrlExpiry,
	handleFsServiceRequest,
	handleFsSignedRequest,
	type FsObjectStore,
	type FsSignRequest,
} from "@meetploy/shared";

import { getS3Config, type S3EnvBindings } from "./load.js";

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
	// eslint-disable-next-line no-console
	console.error("File storage request failed", error);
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
				const expires = fsSignedUrlExpiry(sign.expiresIn);
				const url = await createFsSignedUrl(signedUrlBase(env, sign.origin), {
					method: sign.method,
					organizationId: scope.organizationId,
					fsName: storage.fsName,
					key: sign.key,
					expires,
					...(sign.method === "PUT"
						? { contentType: sign.contentType, maxSize: sign.maxSize }
						: {
								disposition: sign.contentDisposition,
								filename: sign.filename,
							}),
				});
				return { url, expiresAt: new Date(expires * 1000) };
			},
		});
	} catch (error) {
		return failure(error);
	}
}

/**
 * Serves a signed URL when the request is for one: any path on the files
 * origin, or `/_ploy/fs/*` on an app's own host. Returns null otherwise.
 */
export async function handleSignedFileRequest(
	request: Request,
	env: FileStorageEnv,
	host: string,
): Promise<Response | null> {
	const url = new URL(request.url);
	const files = filesOrigin(env);
	let basePath: string;
	if (files && host === files.hostname) {
		basePath = "";
	} else if (url.pathname.startsWith(`${FS_SIGNED_URL_PATH}/`)) {
		basePath = FS_SIGNED_URL_PATH;
	} else {
		return null;
	}
	try {
		return await handleFsSignedRequest(request, {
			basePath,
			resolveStore: (organizationId, fsName) =>
				objectStore(env, organizationId, fsName),
		});
	} catch (error) {
		return failure(error);
	}
}
