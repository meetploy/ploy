import { lstat, readdir, readFile, stat, writeFile } from "fs/promises";
import { join, relative, resolve, sep } from "path";
import { promisify } from "util";
import { gzip } from "zlib";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { logger } from "@meetploy/logger";
import {
	ASSET_INDEX_OBJECT_NAME,
	encodeModulePack,
	isWorkerJavaScriptModulePath,
	hasDotSegment,
	manifestMainModule,
	MODULE_PACK_OBJECT_NAME,
	type ModulePackModule,
	getS3Config,
	DYNAMIC_WORKER_RUNTIME_RESERVED_BYTES,
	dynamicWorkerModuleCodeBytes,
	MAX_DYNAMIC_WORKER_CODE_BYTES,
	serializeAssetIndex,
} from "@meetploy/shared";
import { BuildLogLevel } from "@meetploy/shared/build-enums";

import type { StaticSiteOptions } from "@meetploy/shared";

const MAX_WORKER_BUNDLE_BYTES =
	MAX_DYNAMIC_WORKER_CODE_BYTES - DYNAMIC_WORKER_RUNTIME_RESERVED_BYTES;

const WORKER_CODE_SIZE_WARNING_RATIO = 0.5;
const REPORTED_LARGEST_MODULES = 10;

function formatSize(bytes: number): string {
	if (bytes < 1024) {
		return `${String(bytes)} B`;
	}
	return bytes < 1024 * 1024
		? `${(bytes / 1024).toFixed(1)} KiB`
		: `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

interface ModuleCodeSize {
	path: string;
	bytes: number;
}

function describeLargestModules(
	sizes: ModuleCodeSize[],
	count: number,
): string {
	return [...sizes]
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, count)
		.map(({ path, bytes }) => `${path} (${formatSize(bytes)})`)
		.join(", ");
}

/**
 * Measures worker code the way the runtime does (see
 * dynamicWorkerModuleCodeBytes), logs it, warns well before the limit and
 * fails the build when it is over, so an oversized worker never goes live.
 */
export function checkWorkerCodeSize(
	deploymentId: string,
	modules: ModulePackModule[],
): void {
	const sizes = modules.map((module) => ({
		path: module.path,
		bytes: dynamicWorkerModuleCodeBytes(module),
	}));
	const totalBytes = sizes.reduce((sum, { bytes }) => sum + bytes, 0);
	const percent = Math.round((totalBytes / MAX_WORKER_BUNDLE_BYTES) * 100);
	const limit = `${formatSize(MAX_WORKER_BUNDLE_BYTES)} (${String(MAX_WORKER_BUNDLE_BYTES)} bytes)`;
	const wasmNote = modules.some((module) => module.path.endsWith(".wasm"))
		? " WebAssembly modules count twice because the runtime also loads them as `<path>?module`."
		: "";
	addLogEntry(
		deploymentId,
		BuildLogLevel.INFO,
		`Worker code size: ${formatSize(totalBytes)} across ${String(modules.length)} modules (${String(percent)}% of the ${formatSize(MAX_WORKER_BUNDLE_BYTES)} limit). Largest modules: ${describeLargestModules(sizes, REPORTED_LARGEST_MODULES)}`,
	);

	if (totalBytes > MAX_WORKER_BUNDLE_BYTES) {
		throw new Error(
			`Worker bundle is too large: ${formatSize(totalBytes)} (${String(totalBytes)} bytes) of worker code exceeds the ${limit} limit (the runtime refuses workers over ${String(MAX_DYNAMIC_WORKER_CODE_BYTES)} bytes, ${String(DYNAMIC_WORKER_RUNTIME_RESERVED_BYTES)} of which are reserved for platform modules). Largest modules: ${describeLargestModules(sizes, 5)}.${wasmNote} Reduce the server bundle size, e.g. by moving large dependencies or data files out of the worker.`,
		);
	}

	if (totalBytes > MAX_WORKER_BUNDLE_BYTES * WORKER_CODE_SIZE_WARNING_RATIO) {
		addLogEntry(
			deploymentId,
			BuildLogLevel.WARNING,
			`Worker code uses ${String(percent)}% of the ${limit} limit. Builds over the limit fail; consider moving large dependencies or data files out of the worker.${wasmNote}`,
		);
	}
}

const gzipAsync = promisify(gzip);

const DEFAULT_UPLOAD_CONCURRENCY = 20;

function getUploadConcurrency(): number {
	const envValue = process.env.S3_UPLOAD_CONCURRENCY;
	if (!envValue) {
		return DEFAULT_UPLOAD_CONCURRENCY;
	}
	const parsed = parseInt(envValue, 10);
	if (isNaN(parsed) || parsed < 1) {
		return DEFAULT_UPLOAD_CONCURRENCY;
	}
	return parsed;
}

interface UploadResult {
	success: boolean;
	uploadedFiles: number;
	uploadDirSize: number;
	baseUrl: string;
	error?: string;
}

async function getDirectorySize(dirPath: string): Promise<number> {
	const entries = await readdir(dirPath, { withFileTypes: true });
	let totalSize = 0;

	for (const entry of entries) {
		const fullPath = join(dirPath, entry.name);
		// Use lstat to avoid following symlinks (prevents infinite recursion and double-counting)
		const stats = await lstat(fullPath);

		if (stats.isSymbolicLink()) {
			// Skip symlinks to avoid infinite recursion and double-counting
			continue;
		} else if (stats.isDirectory()) {
			totalSize += await getDirectorySize(fullPath);
		} else if (stats.isFile()) {
			totalSize += stats.size;
		}
	}

	return totalSize;
}

export function getS3Client(): S3Client {
	const {
		endpoint,
		region = "us-east-1",
		accessKeyId,
		secretAccessKey,
	} = getS3Config();

	if (!accessKeyId || !secretAccessKey) {
		throw new Error("S3 credentials not configured");
	}

	return new S3Client({
		region,
		credentials: {
			accessKeyId,
			secretAccessKey,
		},
		...(endpoint && { endpoint }),
		forcePathStyle: !!endpoint,
	});
}

async function uploadFile(
	s3Client: S3Client,
	bucket: string,
	key: string,
	filePath: string,
	contentType: string,
): Promise<void> {
	const fileContent = await readFile(filePath);

	// Gzip the file content
	const gzippedContent = await gzipAsync(fileContent);

	await s3Client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: key,
			Body: gzippedContent,
			ContentType: contentType,
			ContentEncoding: "gzip",
		}),
	);

	logger.debug("Uploaded file", {
		key,
		originalSize: fileContent.length,
		gzippedSize: gzippedContent.length,
		compressionRatio: (
			(1 - gzippedContent.length / fileContent.length) *
			100
		).toFixed(1),
	});
}

function getContentType(filePath: string): string {
	const ext = filePath.split(".").pop()?.toLowerCase();
	const contentTypes: Record<string, string> = {
		html: "text/html",
		css: "text/css",
		js: "application/javascript",
		json: "application/json",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		svg: "image/svg+xml",
		webp: "image/webp",
		woff: "font/woff",
		woff2: "font/woff2",
		ttf: "font/ttf",
		ico: "image/x-icon",
		wasm: "application/wasm",
	};

	return contentTypes[ext || ""] || "application/octet-stream";
}

interface FileToUpload {
	s3Key: string;
	fullPath: string;
	contentType: string;
}

interface PreparedModulePack {
	content: Uint8Array;
	moduleCount: number;
	/** Set when the manifest serves assets and now points at this index. */
	assetIndex: SerializedAssetIndex | null;
}

interface SerializedAssetIndex {
	content: string;
	pathCount: number;
}

async function collectFilesForUpload(
	prefix: string,
	dirPath: string,
	baseDir: string,
	excludedPaths: Set<string> = new Set(),
): Promise<FileToUpload[]> {
	const files: FileToUpload[] = [];
	const entries = await readdir(dirPath, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = join(dirPath, entry.name);
		const resolvedFullPath = resolve(fullPath);

		if (
			Array.from(excludedPaths).some((excludedPath) => {
				if (resolvedFullPath === excludedPath) {
					return true;
				}

				const relativePath = relative(excludedPath, resolvedFullPath);
				return (
					relativePath !== "" &&
					!relativePath.startsWith(`..${sep}`) &&
					relativePath !== ".."
				);
			})
		) {
			continue;
		}

		// Use stat to properly handle symlinks
		let stats;
		try {
			stats = await stat(fullPath);
		} catch (error) {
			if (
				entry.isSymbolicLink() &&
				isRecord(error) &&
				error.code === "ENOENT"
			) {
				logger.warn("Skipping dangling symlink in build output", {
					path: fullPath,
				});
				continue;
			}
			throw error;
		}

		if (stats.isDirectory()) {
			const subFiles = await collectFilesForUpload(
				prefix,
				fullPath,
				baseDir,
				excludedPaths,
			);
			files.push(...subFiles);
		} else if (stats.isFile()) {
			const relativePath = relative(baseDir, fullPath);
			let s3Key = join(prefix, relativePath).replace(/\\/g, "/");

			// Remove ?module suffix from S3 key for WASM files
			// Wrangler creates files like "xxx.wasm?module" but we upload them as "xxx.wasm"
			// and register both paths in the handler
			if (s3Key.endsWith("?module")) {
				s3Key = s3Key.slice(0, -"?module".length);
				logger.debug("Uploading WASM file without ?module suffix", {
					originalName: entry.name,
					s3Key,
				});
			}

			if (hasDotSegment(s3Key)) {
				throw new Error(
					`Cannot upload ${relativePath}: "." and ".." are not allowed as folder or file names`,
				);
			}

			const contentType = getContentType(s3Key);
			files.push({ s3Key, fullPath, contentType });
		}
	}

	return files;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBuildManifest(
	manifestPath: string,
): Promise<Record<string, unknown>> {
	let manifestContent: string;
	try {
		manifestContent = await readFile(manifestPath, "utf-8");
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") {
			return { version: 1 };
		}
		throw error;
	}

	const parsedManifest: unknown = JSON.parse(manifestContent);
	if (!isRecord(parsedManifest)) {
		throw new Error(`Invalid build manifest at ${manifestPath}`);
	}

	return parsedManifest;
}

function getRelativeUploadPath(prefix: string, s3Key: string): string | null {
	const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
	if (!s3Key.startsWith(normalizedPrefix)) {
		return null;
	}

	return s3Key.slice(normalizedPrefix.length);
}

export function buildAssetIndex(
	assetsPrefix: string,
	files: FileToUpload[],
): SerializedAssetIndex | null {
	const keyPrefix = `${assetsPrefix}/`;
	const paths = new Set<string>();
	for (const file of files) {
		if (file.s3Key.startsWith(keyPrefix)) {
			paths.add(file.s3Key.slice(assetsPrefix.length));
		}
	}

	const content = serializeAssetIndex({
		version: 1,
		paths: Array.from(paths).sort(),
	});
	if (!content) {
		logger.info("Skipping asset index for a large asset directory", {
			assetCount: paths.size,
		});
		return null;
	}

	return { content, pathCount: paths.size };
}

async function prepareModulePack(
	deploymentId: string,
	outputDir: string,
	prefix: string,
	files: FileToUpload[],
	assetIndex: SerializedAssetIndex | null,
): Promise<PreparedModulePack> {
	const manifestPath = join(outputDir, "ploy-manifest.json");
	const manifest = await readBuildManifest(manifestPath);
	const manifestAssets = manifest.assets;
	const indexedAssets =
		assetIndex && isRecord(manifestAssets) ? assetIndex : null;
	if (isRecord(manifestAssets)) {
		if (indexedAssets) {
			manifestAssets.index = ASSET_INDEX_OBJECT_NAME;
		} else {
			delete manifestAssets.index;
		}
	}
	const mainModule = manifestMainModule(manifest.mainModule);
	if (!mainModule) {
		delete manifest.mainModule;
	}

	const filesByPath = new Map<string, FileToUpload>();
	for (const file of files) {
		const relativePath = getRelativeUploadPath(prefix, file.s3Key);
		if (relativePath) {
			filesByPath.set(relativePath, file);
		}
	}

	const entrypointCandidates = mainModule
		? [mainModule, "index.js"]
		: ["worker.js", "index.js"];
	const entrypoint = entrypointCandidates.find((candidate) =>
		filesByPath.has(candidate),
	);
	if (!entrypoint) {
		throw new Error(
			`Cannot create module pack: worker entrypoint not found in ${outputDir}`,
		);
	}

	const handlers = filesByPath.has("handlers.js") ? "handlers.js" : undefined;
	const selectedPaths = Array.from(filesByPath.keys())
		.filter((modulePath) => {
			return (
				modulePath === entrypoint ||
				modulePath === handlers ||
				modulePath.endsWith(".wasm") ||
				modulePath.endsWith(".bin") ||
				isWorkerJavaScriptModulePath({
					path: modulePath,
					entrypointPath: entrypoint,
					handlersPath: "handlers.js",
					mainModule,
				})
			);
		})
		.sort();

	const modules: ModulePackModule[] = [];
	for (const modulePath of selectedPaths) {
		const file = filesByPath.get(modulePath);
		if (!file) {
			continue;
		}

		const type =
			modulePath === entrypoint || modulePath === handlers
				? "js"
				: modulePath.endsWith(".cjs")
					? "cjs"
					: modulePath.endsWith(".wasm") || modulePath.endsWith(".bin")
						? "data"
						: "js";
		modules.push({
			path: modulePath,
			type,
			content: await readFile(file.fullPath),
		});
	}

	checkWorkerCodeSize(deploymentId, modules);

	const encodedPack = encodeModulePack({
		entrypoint,
		handlers,
		modules,
	});
	const compressedPack = await gzipAsync(encodedPack);

	manifest.modulePack = MODULE_PACK_OBJECT_NAME;
	await writeFile(manifestPath, JSON.stringify(manifest, null, "\t"), "utf-8");

	if (!filesByPath.has("ploy-manifest.json")) {
		files.push({
			s3Key: `${prefix}/ploy-manifest.json`,
			fullPath: manifestPath,
			contentType: "application/json",
		});
	}

	return {
		content: compressedPack,
		moduleCount: modules.length,
		assetIndex: indexedAssets,
	};
}

async function putGzippedJson(
	s3Client: S3Client,
	bucket: string,
	key: string,
	content: string,
): Promise<void> {
	await s3Client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: key,
			Body: await gzipAsync(content),
			ContentType: "application/json",
			ContentEncoding: "gzip",
		}),
	);
}

async function uploadAssetIndex(
	s3Client: S3Client,
	bucket: string,
	prefix: string,
	assetIndex: SerializedAssetIndex,
): Promise<void> {
	await putGzippedJson(
		s3Client,
		bucket,
		`${prefix}/${ASSET_INDEX_OBJECT_NAME}`,
		assetIndex.content,
	);

	logger.debug("Uploaded asset index", {
		assetCount: assetIndex.pathCount,
	});
}

async function collectAssetFiles(
	assetsPrefix: string,
	assetsDir: string,
): Promise<FileToUpload[] | null> {
	try {
		await stat(assetsDir);
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") {
			return null;
		}
		throw error;
	}

	return await collectFilesForUpload(assetsPrefix, assetsDir, assetsDir);
}

async function uploadModulePack(
	s3Client: S3Client,
	bucket: string,
	prefix: string,
	pack: PreparedModulePack,
): Promise<void> {
	await s3Client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: `${prefix}/${MODULE_PACK_OBJECT_NAME}`,
			Body: pack.content,
			ContentType: "application/gzip",
		}),
	);

	logger.debug("Uploaded worker module pack", {
		moduleCount: pack.moduleCount,
		compressedSize: pack.content.byteLength,
	});
}

async function uploadFilesWithConcurrency(
	s3Client: S3Client,
	bucket: string,
	files: FileToUpload[],
	concurrency: number,
): Promise<number> {
	let uploadedCount = 0;
	let index = 0;

	async function uploadNext(): Promise<void> {
		while (index < files.length) {
			const currentIndex = index++;
			const file = files[currentIndex];
			await uploadFile(
				s3Client,
				bucket,
				file.s3Key,
				file.fullPath,
				file.contentType,
			);
			uploadedCount++;
		}
	}

	const workers = Array.from(
		{ length: Math.min(concurrency, files.length) },
		() => uploadNext(),
	);
	await Promise.all(workers);

	return uploadedCount;
}

export async function uploadToS3(
	outputDir: string,
	projectId: string,
	deploymentId: string,
	projectKind?: "static" | "dynamic",
	options?: {
		assetsDir?: string;
		staticAssets?: StaticSiteOptions;
	},
): Promise<UploadResult> {
	try {
		const { bucket, endpoint } = getS3Config();
		const cdnUrl = process.env.CDN_URL || endpoint;

		if (!bucket) {
			throw new Error("S3_BUCKET environment variable not set");
		}

		logger.info("Starting S3 upload", {
			projectId,
			deploymentId,
			bucket,
			outputDir,
		});

		const s3Client = getS3Client();

		const dirStats = await stat(outputDir);
		if (!dirStats.isDirectory()) {
			throw new Error(`Output directory does not exist: ${outputDir}`);
		}

		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			"Uploading worker and assets...",
		);

		logger.info("Uploading worker and assets...", {
			projectId,
			deploymentId,
		});

		const prefix = `sites/${projectId}/${deploymentId}`;

		const uploadStartTime = Date.now();
		let uploadedFiles = 0;
		let uploadDirSize = 0;

		// Calculate total directory size before uploading
		uploadDirSize = await getDirectorySize(outputDir);

		// Upload all files from dist directory (for dynamic builds)
		// This includes worker.js, WASM files, and any other bundled assets
		const isDynamic = projectKind === "dynamic";
		const normalizedAssetsDir = options?.assetsDir
			? resolve(options.assetsDir)
			: undefined;

		// Assets: an explicit build output directory, OpenNext's .open-next/assets
		// next to a dynamic build's dist directory, or a static build's outputDir.
		let assetsDir: string;
		if (normalizedAssetsDir) {
			assetsDir = normalizedAssetsDir;
		} else if (isDynamic) {
			assetsDir = join(outputDir, "..", ".open-next", "assets");
		} else {
			assetsDir = outputDir;
		}
		const assetsPrefix = `${prefix}/assets`;
		const assetFiles = await collectAssetFiles(assetsPrefix, assetsDir);

		if (isDynamic) {
			const platformKeys = new Set([
				`${prefix}/${ASSET_INDEX_OBJECT_NAME}`,
				`${prefix}/${MODULE_PACK_OBJECT_NAME}`,
			]);
			const manifestKey = `${prefix}/ploy-manifest.json`;
			const manifestPath = resolve(outputDir, "ploy-manifest.json");
			const distFiles = (
				await collectFilesForUpload(
					prefix,
					outputDir,
					outputDir,
					normalizedAssetsDir
						? new Set([normalizedAssetsDir])
						: new Set<string>(),
				)
			).filter(
				(file) =>
					!platformKeys.has(file.s3Key) &&
					(file.s3Key !== manifestKey ||
						resolve(file.fullPath) === manifestPath),
			);
			const modulePack = await prepareModulePack(
				deploymentId,
				outputDir,
				prefix,
				distFiles,
				buildAssetIndex(assetsPrefix, [...distFiles, ...(assetFiles ?? [])]),
			);
			const { assetIndex } = modulePack;
			const [distCount] = await Promise.all([
				uploadFilesWithConcurrency(
					s3Client,
					bucket,
					distFiles,
					getUploadConcurrency(),
				),
				uploadModulePack(s3Client, bucket, prefix, modulePack),
				assetIndex
					? uploadAssetIndex(s3Client, bucket, prefix, assetIndex)
					: undefined,
			]);
			uploadedFiles += distCount + 1 + (assetIndex ? 1 : 0);
			logger.info("Uploaded all files from dist directory", {
				count: distCount,
				modulePackModules: modulePack.moduleCount,
				indexedAssets: assetIndex?.pathCount,
			});
		}

		if (assetFiles) {
			const assetsCount = await uploadFilesWithConcurrency(
				s3Client,
				bucket,
				assetFiles,
				getUploadConcurrency(),
			);
			uploadedFiles += assetsCount;
			if (isDynamic) {
				uploadDirSize += await getDirectorySize(assetsDir);
			}
			logger.info(isDynamic ? "Uploaded assets" : "Uploaded static assets", {
				count: assetsCount,
				assetsDir,
			});

			// Static builds carry no manifest of their own. A platform manifest
			// pointing at the index lets the handler skip storage misses; it is
			// written last, so it never points at a missing index.
			const staticAssetIndex = isDynamic
				? null
				: buildAssetIndex(assetsPrefix, assetFiles);
			if (staticAssetIndex) {
				await uploadAssetIndex(s3Client, bucket, prefix, staticAssetIndex);
				uploadedFiles++;
			}
			if (!isDynamic && (staticAssetIndex || options?.staticAssets)) {
				await putGzippedJson(
					s3Client,
					bucket,
					`${prefix}/ploy-manifest.json`,
					JSON.stringify({
						version: 1,
						assets: {
							...options?.staticAssets,
							index: staticAssetIndex ? ASSET_INDEX_OBJECT_NAME : undefined,
						},
					}),
				);
				uploadedFiles++;
			}
		} else {
			logger.info(
				`No assets directory found at ${assetsDir}, skipping assets upload`,
			);
		}

		const uploadDuration = Date.now() - uploadStartTime;
		logger.info("S3 upload command completed", {
			projectId,
			deploymentId,
			uploadedFiles,
			duration: `${uploadDuration}ms`,
		});

		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`S3 upload completed in ${uploadDuration}ms`,
			"S3 PutObject",
		);

		const baseUrl = cdnUrl
			? `${cdnUrl}/${prefix}`
			: `https://${bucket}.s3.amazonaws.com/${prefix}`;

		logger.info("Upload done", {
			projectId,
			deploymentId,
			uploadedFiles,
			baseUrl,
		});

		await addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Upload done. ${uploadedFiles} files uploaded.`,
		);

		return {
			success: true,
			uploadedFiles,
			uploadDirSize,
			baseUrl,
		};
	} catch (error) {
		logger.error(
			"S3 upload failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		await addLogEntry(
			deploymentId,
			BuildLogLevel.ERROR,
			`Upload failed: ${error instanceof Error ? error.message : String(error)}`,
		);

		return {
			success: false,
			uploadedFiles: 0,
			uploadDirSize: 0,
			baseUrl: "",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
