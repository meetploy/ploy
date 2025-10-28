import { S3mini } from "s3mini";

export const MIME_TYPES: Record<string, string> = {
	".js": "application/javascript",
	".mjs": "application/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".ico": "image/x-icon",
	".txt": "text/plain",
	".html": "text/html",
};

interface FilesBinding {
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

interface DirectoryEntry {
	name: string;
	type: "file" | "directory";
}

interface S3Config {
	bucket: string;
	endpoint?: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
}

function getS3Config(): S3Config | null {
	const bucket = process.env.S3_BUCKET;
	const endpoint = process.env.S3_ENDPOINT;
	const region = process.env.S3_REGION || "us-east-1";
	const accessKeyId = process.env.S3_ACCESS_KEY_ID;
	const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;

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

function createS3Client(config: S3Config): S3mini {
	return new S3mini({
		accessKeyId: config.accessKeyId,
		secretAccessKey: config.secretAccessKey,
		endpoint: config.endpoint
			? `${config.endpoint}/${config.bucket}`
			: `https://${config.bucket}.s3.${config.region}.amazonaws.com`,
		region: config.region,
	});
}

async function loadModulesFromS3(
	s3Config: S3Config,
	basePath: string,
): Promise<Record<string, { js?: string; cjs?: string }>> {
	const modules: Record<string, { js?: string; cjs?: string }> = {};
	const s3Client = createS3Client(s3Config);

	const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;

	const objects = await s3Client.listObjects("/", prefix);

	if (!objects || objects.length === 0) {
		throw new Error(`No modules found in S3 bucket at ${prefix}`);
	}

	for (const obj of objects) {
		if (!obj.Key) {
			continue;
		}

		const fileName = obj.Key.substring(prefix.length);

		if (
			fileName.startsWith("assets/") ||
			fileName.startsWith("node_modules/")
		) {
			continue;
		}

		if (
			fileName.endsWith(".js") ||
			fileName.endsWith(".mjs") ||
			fileName.endsWith(".cjs")
		) {
			const content = await s3Client.getObject(obj.Key);

			if (content) {
				if (fileName.endsWith(".cjs")) {
					modules[fileName] = { cjs: content };
				} else if (fileName.endsWith(".js") || fileName.endsWith(".mjs")) {
					modules[fileName] = { js: content };
				}
			}
		}
	}

	if (Object.keys(modules).length === 0) {
		throw new Error(`No modules found in S3 bucket at ${prefix}`);
	}

	return modules;
}

async function loadModulesFromFilesBinding(
	filesBinding: FilesBinding,
	basePath: string,
): Promise<Record<string, { js?: string; cjs?: string }>> {
	const modules: Record<string, { js?: string; cjs?: string }> = {};

	async function walkDirectory(dirPath: string): Promise<void> {
		const response = await filesBinding.fetch("http://dummy/" + dirPath);

		if (!response.ok) {
			return;
		}

		const entries = (await response.json()) as DirectoryEntry[];

		for (const entry of entries) {
			if (entry.name === "assets" || entry.name === "node_modules") {
				continue;
			}

			const fullPath = dirPath ? `${dirPath}${entry.name}` : entry.name;

			if (entry.type === "directory") {
				await walkDirectory(fullPath + "/");
			} else if (entry.type === "file") {
				const fileResponse = await filesBinding.fetch(
					"http://dummy/" + fullPath,
				);
				if (fileResponse.ok) {
					const content = await fileResponse.text();

					let modulePath = fullPath.startsWith("/")
						? fullPath.substring(1)
						: fullPath;

					if (fullPath.endsWith(".cjs")) {
						modules[modulePath] = { cjs: content };
					} else if (fullPath.endsWith(".js") || fullPath.endsWith(".mjs")) {
						modules[modulePath] = { js: content };
					}
				}
			}
		}
	}

	await walkDirectory(basePath);

	if (Object.keys(modules).length === 0) {
		throw new Error(`No modules found in ${basePath}`);
	}

	return modules;
}

export async function loadModulesFromFiles(
	filesBinding: FilesBinding,
	basePath: string,
): Promise<Record<string, { js?: string; cjs?: string }>> {
	const s3Config = getS3Config();

	if (s3Config) {
		return await loadModulesFromS3(s3Config, basePath);
	}

	return await loadModulesFromFilesBinding(filesBinding, basePath);
}
