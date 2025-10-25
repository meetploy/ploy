import { mkdir, readdir, readFile, rm, stat } from "fs/promises";
import { join, relative } from "path";

import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

import { execStream } from "@/utils/exec-stream.js";

import { db, DeploymentLogLevel, tables } from "@ploy/db";
import { logger } from "@ploy/logger";

async function addLogEntry(
	deploymentId: string,
	level: DeploymentLogLevel,
	message: string,
	command?: string,
): Promise<void> {
	try {
		await db.insert(tables.deploymentLog).values({
			deploymentId,
			level,
			message,
			command,
		});
	} catch (error) {
		logger.error(
			"Failed to add log entry",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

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

async function deleteNodeModules(dirPath: string): Promise<number> {
	let deletedCount = 0;
	const entries = await readdir(dirPath, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = join(dirPath, entry.name);

		if (entry.isDirectory()) {
			if (entry.name === "node_modules") {
				await rm(fullPath, { recursive: true, force: true });
				deletedCount++;
				logger.debug("Deleted node_modules directory", { path: fullPath });
			} else {
				deletedCount += await deleteNodeModules(fullPath);
			}
		}
	}

	return deletedCount;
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

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Removing node_modules...",
		);

		logger.info("Removing node_modules from output directory", {
			outputDir,
		});

		const deleteStartTime = Date.now();
		const deletedCount = await deleteNodeModules(outputDir);
		const deleteDuration = Date.now() - deleteStartTime;

		logger.info("Removed node_modules directories", {
			count: deletedCount,
			duration: `${deleteDuration}ms`,
		});

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Removed ${deletedCount} node_modules directories in ${deleteDuration}ms`,
		);

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Uploading assets...",
		);

		logger.info("Uploading assets...", {
			projectId,
			deploymentId,
		});

		const outputDirContents = await readdir(outputDir);
		logger.info("Output directory contents", {
			outputDir,
			contents: outputDirContents,
			count: outputDirContents.length,
		});

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Output directory contains ${outputDirContents.length} items: ${outputDirContents.join(", ")}`,
		);

		const copyStartTime = Date.now();
		const copyCommand = `rsync -a "${outputDir}/" "${destDir}/"`;

		logger.info("About to execute rsync", {
			outputDir,
			destDir,
			command: copyCommand,
		});

		try {
			const preRsyncCheck = await stat(outputDir);
			logger.info("Pre-rsync directory check passed", {
				isDirectory: preRsyncCheck.isDirectory(),
			});

			const verifyContents = await readdir(outputDir);
			logger.info("Verified directory contents right before rsync", {
				outputDir,
				contents: verifyContents,
				count: verifyContents.length,
			});
		} catch (error) {
			logger.error(
				"Output directory disappeared before rsync",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw new Error(
				`Output directory not accessible before rsync: ${outputDir}`,
			);
		}

		const copyResult = await execStream(copyCommand, {
			deploymentId,
			command: "cp -R",
		});

		if (copyResult.exitCode !== 0) {
			throw new Error(`Failed to copy files: ${copyResult.stderr}`);
		}

		const copyDuration = Date.now() - copyStartTime;
		logger.info("Copy command completed", {
			projectId,
			deploymentId,
			duration: `${copyDuration}ms`,
		});

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Copy completed in ${copyDuration}ms`,
			"cp -R",
		);

		const uploadedFiles = await countFiles(destDir);
		const baseUrl = `file://${uploadDir}/sites/${projectId}/${deploymentId}`;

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
			"Local upload failed",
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
		return await uploadToLocal(outputDir, projectId, deploymentId, "/tmp/fs");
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

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Removing node_modules...",
		);

		logger.info("Removing node_modules from output directory", {
			outputDir,
		});

		const deleteStartTime = Date.now();
		const deletedCount = await deleteNodeModules(outputDir);
		const deleteDuration = Date.now() - deleteStartTime;

		logger.info("Removed node_modules directories", {
			count: deletedCount,
			duration: `${deleteDuration}ms`,
		});

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			`Removed ${deletedCount} node_modules directories in ${deleteDuration}ms`,
		);

		await addLogEntry(
			deploymentId,
			DeploymentLogLevel.INFO,
			"Uploading assets...",
		);

		logger.info("Uploading assets...", {
			projectId,
			deploymentId,
		});

		const prefix = `sites/${projectId}/${deploymentId}`;

		const uploadStartTime = Date.now();

		const uploadedFiles = await uploadDirectory(
			s3Client,
			bucket,
			prefix,
			outputDir,
			outputDir,
		);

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
