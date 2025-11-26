import { readdir, readFile, stat } from "fs/promises";
import { join, relative } from "path";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { DeploymentLogLevel } from "@ploy/db";
import { logger } from "@ploy/logger";

interface UploadResult {
	success: boolean;
	uploadedFiles: number;
	baseUrl: string;
	error?: string;
}

function getS3Client(): S3Client {
	const isProduction = process.env.NODE_ENV === "production";

	// Use defaults in development/test, require explicit config in production
	const endpoint =
		process.env.S3_ENDPOINT ||
		(!isProduction ? "http://localhost:9000" : undefined);
	const region = process.env.S3_REGION || "us-east-1";
	const accessKeyId =
		process.env.S3_ACCESS_KEY_ID || (!isProduction ? "minioadmin" : undefined);
	const secretAccessKey =
		process.env.S3_SECRET_ACCESS_KEY ||
		(!isProduction ? "minioadmin" : undefined);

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

	await s3Client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: key,
			Body: fileContent,
			ContentType: contentType,
		}),
	);

	logger.debug("Uploaded file", { key, size: fileContent.length });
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

async function uploadDirectory(
	s3Client: S3Client,
	bucket: string,
	prefix: string,
	dirPath: string,
	baseDir: string,
): Promise<number> {
	let uploadedCount = 0;
	const entries = await readdir(dirPath, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = join(dirPath, entry.name);

		// Use stat to properly handle symlinks
		const stats = await stat(fullPath);

		if (stats.isDirectory()) {
			uploadedCount += await uploadDirectory(
				s3Client,
				bucket,
				prefix,
				fullPath,
				baseDir,
			);
		} else if (stats.isFile()) {
			const relativePath = relative(baseDir, fullPath);
			let s3Key = join(prefix, relativePath).replace(/\\/g, "/");

			// Remove ?module suffix from S3 key for WASM files
			// Wrangler creates files like "xxx.wasm?module" but we upload them as "xxx.wasm"
			// and register both paths in the handler
			if (s3Key.includes("?module")) {
				s3Key = s3Key.replace("?module", "");
				logger.debug("Uploading WASM file without ?module suffix", {
					originalName: entry.name,
					s3Key,
				});
			}

			const contentType = getContentType(s3Key);

			await uploadFile(s3Client, bucket, s3Key, fullPath, contentType);
			uploadedCount++;
		}
	}

	return uploadedCount;
}

export async function uploadToS3(
	outputDir: string,
	projectId: string,
	deploymentId: string,
	projectKind?: "static" | "dynamic",
): Promise<UploadResult> {
	try {
		const isProduction = process.env.NODE_ENV === "production";
		const bucket =
			process.env.S3_BUCKET || (!isProduction ? "ploy" : undefined);
		const cdnUrl = process.env.CDN_URL || process.env.S3_ENDPOINT;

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
			DeploymentLogLevel.INFO,
			"Uploading worker and assets...",
		);

		logger.info("Uploading worker and assets...", {
			projectId,
			deploymentId,
		});

		const prefix = `sites/${projectId}/${deploymentId}`;

		const uploadStartTime = Date.now();
		let uploadedFiles = 0;

		// Upload all files from dist directory (for dynamic builds)
		// This includes worker.js, WASM files, and any other bundled assets
		const isDynamic = projectKind === "dynamic";
		if (isDynamic) {
			try {
				await stat(outputDir);
				const distCount = await uploadDirectory(
					s3Client,
					bucket,
					prefix,
					outputDir,
					outputDir,
				);
				uploadedFiles += distCount;
				logger.info("Uploaded all files from dist directory", {
					count: distCount,
				});
			} catch {
				throw new Error(`dist directory not found at ${outputDir}`);
			}
		}

		// Upload assets directory
		// For dynamic builds: assets are in .open-next/assets (go up from dist directory)
		// For static builds: assets are directly in the outputDir (the out directory)
		let assetsDir: string;
		if (isDynamic) {
			// The outputDir is 'dist', so we need to go up one level and look in .open-next/assets
			assetsDir = join(outputDir, "..", ".open-next", "assets");
		} else {
			// For static builds, the outputDir itself is the assets directory
			assetsDir = outputDir;
		}

		try {
			await stat(assetsDir);
			const assetsPrefix = `${prefix}/assets`;
			const assetsCount = await uploadDirectory(
				s3Client,
				bucket,
				assetsPrefix,
				assetsDir,
				assetsDir,
			);
			uploadedFiles += assetsCount;
			logger.info(
				isDynamic
					? "Uploaded assets from .open-next/assets"
					: "Uploaded static assets",
				{
					count: assetsCount,
				},
			);
		} catch {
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
			DeploymentLogLevel.INFO,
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
			DeploymentLogLevel.INFO,
			`Upload done. ${uploadedFiles} files uploaded.`,
		);

		return {
			success: true,
			uploadedFiles,
			baseUrl,
		};
	} catch (error) {
		logger.error(
			"S3 upload failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.ERROR,
			`Upload failed: ${error instanceof Error ? error.message : String(error)}`,
		);

		return {
			success: false,
			uploadedFiles: 0,
			baseUrl: "",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
