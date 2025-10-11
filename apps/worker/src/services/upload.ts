import { exec } from "child_process";
import { mkdir, readdir, readFile, stat } from "fs/promises";
import { join, relative } from "path";
import { promisify } from "util";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { logger } from "@ploy/logger";

const execAsync = promisify(exec);

interface UploadResult {
	success: boolean;
	uploadedFiles: number;
	baseUrl: string;
	error?: string;
}

function getS3Client(): S3Client {
	const endpoint = process.env.S3_ENDPOINT;
	const region = process.env.S3_REGION || "us-east-1";
	const accessKeyId = process.env.S3_ACCESS_KEY_ID;
	const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;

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

		if (entry.isDirectory()) {
			uploadedCount += await uploadDirectory(
				s3Client,
				bucket,
				prefix,
				fullPath,
				baseDir,
			);
		} else {
			const relativePath = relative(baseDir, fullPath);
			const s3Key = join(prefix, relativePath).replace(/\\/g, "/");
			const contentType = getContentType(fullPath);

			await uploadFile(s3Client, bucket, s3Key, fullPath, contentType);
			uploadedCount++;
		}
	}

	return uploadedCount;
}

async function countFiles(dirPath: string): Promise<number> {
	let count = 0;
	const entries = await readdir(dirPath, { withFileTypes: true });

	for (const entry of entries) {
		if (entry.isDirectory()) {
			count += await countFiles(join(dirPath, entry.name));
		} else {
			count++;
		}
	}

	return count;
}

async function uploadToLocal(
	outputDir: string,
	projectId: string,
	deploymentId: string,
	uploadDir: string,
): Promise<UploadResult> {
	try {
		logger.info("Starting local upload", {
			projectId,
			deploymentId,
			outputDir,
			uploadDir,
		});

		const dirStats = await stat(outputDir);
		if (!dirStats.isDirectory()) {
			throw new Error(`Output directory does not exist: ${outputDir}`);
		}

		const destDir = join(uploadDir, "sites", projectId, deploymentId);
		await mkdir(destDir, { recursive: true });

		await execAsync(`cp -a "${outputDir}/." "${destDir}/"`);

		const uploadedFiles = await countFiles(destDir);
		const baseUrl = `file://${uploadDir}/sites/${projectId}/${deploymentId}`;

		logger.info("Local upload completed", {
			projectId,
			deploymentId,
			uploadedFiles,
			baseUrl,
		});

		return {
			success: true,
			uploadedFiles,
			baseUrl,
		};
	} catch (error) {
		logger.error(
			"Local upload failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		return {
			success: false,
			uploadedFiles: 0,
			baseUrl: "",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function uploadToS3(
	outputDir: string,
	projectId: string,
	deploymentId: string,
): Promise<UploadResult> {
	const localOutputDir = process.env.FS_DIR;

	if (localOutputDir) {
		logger.info("Using local upload (FS_DIR configured)", {
			outputDir: localOutputDir,
		});
		return await uploadToLocal(
			outputDir,
			projectId,
			deploymentId,
			localOutputDir,
		);
	}

	const isProduction = process.env.NODE_ENV === "production";

	if (!isProduction) {
		logger.info("Using local upload (non-production environment)");
		return await uploadToLocal(
			outputDir,
			projectId,
			deploymentId,
			"/tmp/ploy/fs",
		);
	}

	try {
		const bucket = process.env.S3_BUCKET;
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

		const prefix = `sites/${projectId}/${deploymentId}`;

		const uploadedFiles = await uploadDirectory(
			s3Client,
			bucket,
			prefix,
			outputDir,
			outputDir,
		);

		const baseUrl = cdnUrl
			? `${cdnUrl}/${prefix}`
			: `https://${bucket}.s3.amazonaws.com/${prefix}`;

		logger.info("S3 upload completed", {
			projectId,
			deploymentId,
			uploadedFiles,
			baseUrl,
		});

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

		return {
			success: false,
			uploadedFiles: 0,
			baseUrl: "",
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
