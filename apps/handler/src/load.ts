import { S3mini } from "@steebchen/s3mini";

import { formatError } from "@/error.js";

import {
	decodeModulePack,
	dynamicWorkerBinaryModuleKeys,
	hasDotSegment,
	isWorkerJavaScriptModulePath,
	MODULE_PACK_OBJECT_NAME,
	manifestMainModule,
	createS3RequestClient,
} from "@meetploy/shared";

import { validateStaticSiteRules } from "./static-rules.js";

import type { StaticSiteOptions } from "./static-site.js";

/** The manifest was read successfully but is not a static asset manifest. */
export class InvalidStaticManifestError extends Error {}

export { hasDotSegment };

export function isPrivateNextJsCachePath(pathname: string): boolean {
	try {
		const parts: string[] = [];
		for (const part of decodeURIComponent(pathname).split("/")) {
			if (part === "..") {
				parts.pop();
			} else if (part && part !== ".") {
				parts.push(part);
			}
		}
		const path = parts.join("/");
		return (
			path === "cdn-cgi/_next_cache" || path.startsWith("cdn-cgi/_next_cache/")
		);
	} catch {
		return false;
	}
}

const MODULE_DOWNLOAD_CONCURRENCY = 8;

export interface S3Config {
	bucket: string;
	endpoint?: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
}

export interface S3EnvBindings {
	S3_BUCKET?: string;
	S3_ENDPOINT?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	s3?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export function getS3Config(env: S3EnvBindings): S3Config | null {
	const bucket = env.S3_BUCKET;
	const endpoint = env.S3_ENDPOINT;
	const region = env.S3_REGION ?? "us-east-1";
	const accessKeyId = env.S3_ACCESS_KEY_ID;
	const secretAccessKey = env.S3_SECRET_ACCESS_KEY;

	if (!bucket || !accessKeyId || !secretAccessKey) {
		return null;
	}

	return {
		bucket,
		endpoint,
		region,
		accessKeyId,
		secretAccessKey,
	};
}

// eslint-disable-next-line no-control-regex
const UNSAFE_ASSET_PATH_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

/**
 * The object key of a deployment asset, or null when `assetPath` could leave
 * the deployment's `assets/` prefix. URL parsing collapses `.` and `..`
 * segments before the storage request is signed, so they must never reach a
 * key built from request input.
 */
export function assetObjectKey(
	fsDir: string,
	assetPath: string,
): string | null {
	if (
		!assetPath.startsWith("/") ||
		UNSAFE_ASSET_PATH_CHARACTERS.test(assetPath) ||
		hasDotSegment(assetPath)
	) {
		return null;
	}
	return `${fsDir}assets${assetPath}`;
}

export function createS3Client(
	config: S3Config,
	s3Service?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): S3mini {
	// For custom endpoints (GCS, MinIO), include bucket in path: endpoint/bucket
	// s3mini will append object keys after the endpoint
	// For AWS S3 (no custom endpoint), use subdomain format: bucket.s3.region.amazonaws.com
	const endpoint = config.endpoint
		? `${config.endpoint}/${config.bucket}`
		: `https://${config.bucket}.s3.${config.region}.amazonaws.com`;

	let customFetch:
		| ((url: RequestInfo | URL, init?: RequestInit) => Promise<Response>)
		| undefined;

	if (s3Service) {
		customFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
			const fullUrl =
				typeof url === "string"
					? url
					: url instanceof URL
						? url.toString()
						: url.url;

			return await s3Service.fetch(fullUrl, init);
		};
	}

	return new S3mini({
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		endpoint,
		region: config.region,
		fetch: customFetch,
	});
}

export interface LoadModulesResult {
	modules: Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer; wasm?: ArrayBuffer }
	>;
	hasHandlers: boolean;
	entrypointKey: string;
}

// Wasm must be registered as a `wasm` module so the loader compiles it and the
// import yields a WebAssembly.Module. As a `data` module the import yields raw
// bytes, and compiling those at runtime (WebAssembly.instantiate(bytes)) is
// refused by workerd: "Wasm code generation disallowed by embedder".
function registerBinaryModule(
	modules: LoadModulesResult["modules"],
	key: string,
	content: ArrayBuffer,
): void {
	const isWasm = key.endsWith(".wasm");
	for (const moduleKey of dynamicWorkerBinaryModuleKeys(key)) {
		modules[moduleKey] = isWasm ? { wasm: content } : { data: content };
	}
}

export interface BuildManifest {
	version: number;
	mainModule?: string;
	modulePack?: string;
	assets?: StaticSiteOptions & {
		binding?: string;
		htmlHandling?: "none";

		runWorkerFirst?: boolean | string[];
		/** Object listing every uploaded asset path; see ASSET_INDEX_OBJECT_NAME. */
		index?: string;
		/** Missing on builds that store all assets as gzip. */
		encoding?: string;
	};
	/** Next.js options the builder recorded; `cache: "isr"` enables the ISR cache. */
	nextjs?: {
		cache?: string;
	};
}

/** Whether a deployment opted into the Next.js ISR cache (`nextjs.cache: isr`). */
export function usesNextjsIsrCache(
	manifest: BuildManifest | null | undefined,
): boolean {
	return manifest?.nextjs?.cache === "isr";
}

interface WorkerModuleKeyOptions {
	prefix: string;
	key: string;
	workerKey: string;
	handlersKey: string;
	mainModule?: string;
}

async function runWithConcurrency<T>(
	items: T[],
	concurrency: number,
	task: (item: T) => Promise<void>,
): Promise<void> {
	let nextItemIndex = 0;

	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		async () => {
			while (nextItemIndex < items.length) {
				const item = items[nextItemIndex];
				nextItemIndex += 1;
				await task(item);
			}
		},
	);

	await Promise.all(workers);
}

export function isWorkerModuleKey({
	prefix,
	key,
	workerKey,
	handlersKey,
	mainModule,
}: WorkerModuleKeyOptions): boolean {
	if (
		!key.startsWith(prefix) ||
		!workerKey.startsWith(prefix) ||
		!handlersKey.startsWith(prefix)
	) {
		return false;
	}

	return isWorkerJavaScriptModulePath({
		path: key.slice(prefix.length),
		entrypointPath: workerKey.slice(prefix.length),
		handlersPath: handlersKey.slice(prefix.length),
		mainModule,
	});
}

async function loadBuildManifestFromS3(
	s3Client: S3mini,
	prefix: string,
): Promise<BuildManifest | null> {
	try {
		const manifestContent = await s3Client.getObject(
			`${prefix}ploy-manifest.json`,
		);
		if (!manifestContent) {
			return null;
		}

		try {
			return JSON.parse(manifestContent) as BuildManifest;
		} catch (error) {
			const formattedError = formatError(error);
			// eslint-disable-next-line no-console
			console.warn(
				`[loader] Failed to parse ploy-manifest.json for prefix ${prefix}: ${String(formattedError.message)}`,
			);
			return null;
		}
	} catch {
		return null;
	}
}

export async function loadBuildManifest(
	basePath: string,
	env: S3EnvBindings,
	staticSite = false,
): Promise<BuildManifest | null> {
	const s3Config = getS3Config(env);
	if (!s3Config) {
		throw new Error("S3 configuration is required");
	}

	const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;
	if (staticSite) {
		// Only a confirmed absence is a legacy site. Treating a failed read as
		// an empty manifest would silently bypass CSP, cache and redirect rules.
		const storage = createS3RequestClient(s3Config, (input, init) =>
			env.s3 ? env.s3.fetch(input, init) : fetch(input, init),
		);
		const response = await storage.request(
			"GET",
			`${prefix}ploy-manifest.json`,
		);
		if (response.status !== 200) {
			await response.body?.cancel();
			if (response.status === 404) {
				return null;
			}
			throw new Error("Static manifest unavailable");
		}
		const manifest = (await response.json()) as BuildManifest;
		const assets = manifest?.assets;
		if (
			manifest?.version !== 1 ||
			!assets ||
			typeof assets !== "object" ||
			Array.isArray(assets) ||
			(assets.notFoundHandling !== undefined &&
				!["none", "404-page", "single-page-application"].includes(
					assets.notFoundHandling,
				))
		) {
			throw new InvalidStaticManifestError("Invalid static manifest");
		}
		validateStaticSiteRules(assets);
		return manifest;
	}
	const s3Client = createS3Client(s3Config, env.s3);
	return await loadBuildManifestFromS3(s3Client, prefix);
}

async function loadModulesFromS3(
	s3Config: S3Config,
	basePath: string,
	s3Service?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
	providedManifest?: BuildManifest | null,
): Promise<LoadModulesResult> {
	const s3Client = createS3Client(s3Config, s3Service);

	const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;
	const manifest =
		providedManifest === undefined
			? await loadBuildManifestFromS3(s3Client, prefix)
			: providedManifest;

	if (manifest?.modulePack === MODULE_PACK_OBJECT_NAME) {
		const packedModules = await loadModulePackFromS3(s3Client, prefix);
		if (packedModules) {
			return packedModules;
		}
	}

	const modules: Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer }
	> = {};

	// Load the bundled worker.js file directly, fallback to index.js for simple workers
	const mainModule = manifestMainModule(manifest?.mainModule);
	let workerKey = `${prefix}${mainModule ?? "worker.js"}`;
	let content: string | null = null;

	try {
		content = await s3Client.getObject(workerKey);
	} catch {
		// worker.js not found, will try index.js
	}

	if (!content) {
		// Fallback to index.js for simple workers
		workerKey = `${prefix}index.js`;
		try {
			content = await s3Client.getObject(workerKey);
		} catch (error) {
			const formattedError = formatError(error);
			// eslint-disable-next-line no-console
			console.error(
				"[loader] Failed to load worker.js and index.js:",
				formattedError,
			);
			throw new Error(
				`Failed to load bundled worker (tried worker.js and index.js): ${String(formattedError.message)}`,
			);
		}
	}

	if (!content) {
		throw new Error(
			`Worker file not found at ${prefix} (tried worker.js and index.js)`,
		);
	}

	modules[workerKey] = { js: content };

	// Try to load handlers.js (Ploy queue/workflow handlers for Next.js apps)
	let hasHandlers = false;
	const handlersKey = `${prefix}handlers.js`;
	try {
		const handlersContent = await s3Client.getObject(handlersKey);
		if (handlersContent) {
			modules[handlersKey] = { js: handlersContent };
			hasHandlers = true;
		}
	} catch {
		// handlers.js not found, that's OK - not all projects have queue/workflow handlers
	}

	// Load all binary module files (WASM and .bin) in the deployment directory
	try {
		const objects = await s3Client.listObjects("/", prefix);

		if (objects) {
			await runWithConcurrency(
				objects,
				MODULE_DOWNLOAD_CONCURRENCY,
				async (obj) => {
					if (!obj.Key || hasDotSegment(obj.Key)) {
						return;
					}
					const key = obj.Key;

					const isWorkerChunk = isWorkerModuleKey({
						prefix,
						key,
						workerKey,
						handlersKey,
						mainModule,
					});

					if (isWorkerChunk) {
						try {
							const chunkContent = await s3Client.getObject(key);
							if (chunkContent) {
								modules[key] = key.endsWith(".cjs")
									? { cjs: chunkContent }
									: { js: chunkContent };
							}
						} catch (error) {
							const formattedError = formatError(error);
							// eslint-disable-next-line no-console
							console.error(
								`[loader] Failed to load JS chunk ${key}:`,
								formattedError,
							);
						}
					}

					// Match WASM files - must end with .wasm (not .wasm.map or other extensions)
					// This includes both simple names (resvg.wasm) and hashed names (77d9f...-resvg.wasm)
					if (key.endsWith(".wasm")) {
						try {
							const response = await s3Client.getObjectResponse(key);
							if (response) {
								registerBinaryModule(
									modules,
									key,
									await response.arrayBuffer(),
								);
							}
						} catch (error) {
							const formattedError = formatError(error);
							// eslint-disable-next-line no-console
							console.error(
								`[loader] Failed to load WASM file ${key}:`,
								formattedError,
							);
						}
					}

					// Match .bin files (e.g. .ttf.bin font files used by @vercel/og's getFallbackFont)
					// These are binary data modules imported by the worker at runtime
					if (key.endsWith(".bin")) {
						try {
							const response = await s3Client.getObjectResponse(key);
							if (response) {
								registerBinaryModule(
									modules,
									key,
									await response.arrayBuffer(),
								);
							}
						} catch (error) {
							const formattedError = formatError(error);
							// eslint-disable-next-line no-console
							console.error(
								`[loader] Failed to load binary file ${key}:`,
								formattedError,
							);
						}
					}
				},
			);
		}
	} catch (error) {
		const formattedError = formatError(error);
		// eslint-disable-next-line no-console
		console.error(
			"[loader] Failed to list binary module files:",
			formattedError,
		);
	}

	return { modules, hasHandlers, entrypointKey: workerKey };
}

async function decompressGzipResponse(response: Response): Promise<Uint8Array> {
	if (!response.body) {
		throw new Error("Module pack response has no body");
	}

	const decompressedStream = response.body.pipeThrough(
		new DecompressionStream("gzip"),
	);
	return new Uint8Array(await new Response(decompressedStream).arrayBuffer());
}

async function loadModulePackFromS3(
	s3Client: S3mini,
	prefix: string,
): Promise<LoadModulesResult | null> {
	try {
		const response = await s3Client.getObjectResponse(
			`${prefix}${MODULE_PACK_OBJECT_NAME}`,
		);
		if (!response) {
			return null;
		}

		const pack = decodeModulePack(await decompressGzipResponse(response));
		const modules: LoadModulesResult["modules"] = {};
		const decoder = new TextDecoder();

		for (const module of pack.modules) {
			const key = `${prefix}${module.path}`;
			if (module.type === "data") {
				registerBinaryModule(
					modules,
					key,
					new Uint8Array(module.content).buffer,
				);
			} else {
				const source = decoder.decode(module.content);
				modules[key] = module.type === "cjs" ? { cjs: source } : { js: source };
			}
		}

		return {
			modules,
			hasHandlers: pack.handlers !== undefined,
			entrypointKey: `${prefix}${pack.entrypoint}`,
		};
	} catch (error) {
		const formattedError = formatError(error);
		// eslint-disable-next-line no-console
		console.warn(
			`[loader] Failed to load module pack for prefix ${prefix}; falling back to individual objects: ${String(formattedError.message)}`,
		);
		return null;
	}
}

export async function loadModulesFromFiles(
	basePath: string,
	env: S3EnvBindings,
	manifest?: BuildManifest | null,
): Promise<LoadModulesResult> {
	const s3Config = getS3Config(env);

	if (!s3Config) {
		throw new Error("S3 configuration is required");
	}

	return await loadModulesFromS3(s3Config, basePath, env.s3, manifest);
}
