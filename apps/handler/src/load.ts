import { S3mini } from "@steebchen/s3mini";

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
	s3Http?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}

export function getS3Config(env: S3EnvBindings): S3Config | null {
	const bucket = env.S3_BUCKET;
	const endpoint = env.S3_ENDPOINT;
	const region = env.S3_REGION || "us-east-1";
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

export function createS3Client(
	config: S3Config,
	s3HttpsService?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
	s3HttpService?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): S3mini {
	// For custom endpoints (GCS, MinIO), include bucket in path: endpoint/bucket
	// s3mini will append object keys after the endpoint
	// For AWS S3 (no custom endpoint), use subdomain format: bucket.s3.region.amazonaws.com
	const endpoint = config.endpoint
		? `${config.endpoint}/${config.bucket}`
		: `https://${config.bucket}.s3.${config.region}.amazonaws.com`;

	// eslint-disable-next-line no-console
	console.log(
		"Creating S3 client with endpoint:",
		endpoint,
		"bucket:",
		config.bucket,
		"region:",
		config.region,
	);

	// Only use service bindings for localhost (local development with MinIO)
	// For production S3 endpoints, use native fetch (global outbound)
	const isLocalhost = config.endpoint?.includes("localhost");

	let customFetch:
		| ((url: RequestInfo | URL, init?: RequestInit) => Promise<Response>)
		| undefined;

	if (isLocalhost) {
		// Determine which service binding to use based on protocol
		const isHttps = endpoint.startsWith("https://");
		const serviceBinding = isHttps ? s3HttpsService : s3HttpService;

		customFetch = serviceBinding
			? async (url: RequestInfo | URL, init?: RequestInit) => {
					const fullUrl =
						typeof url === "string" ? url : (url as any).url || url.toString();

					// If the URL starts with https://, use global fetch directly
					if (fullUrl.startsWith("https://")) {
						return await fetch(url, init);
					}

					return await serviceBinding.fetch(fullUrl, init);
				}
			: undefined;
	} else {
		// Use native fetch for production endpoints with proper binding
		customFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
			const urlString = typeof url === "string" ? url : url.toString();
			// eslint-disable-next-line no-console
			console.log("Fetching URL:", urlString, "method:", init?.method || "GET");
			try {
				const response = await fetch(url, init);
				// eslint-disable-next-line no-console
				console.log(
					"Response status:",
					response.status,
					"statusText:",
					response.statusText,
				);
				return response;
			} catch (error) {
				// eslint-disable-next-line no-console
				console.error(
					"Fetch error:",
					error,
					"message:",
					(error as Error)?.message,
				);
				throw error;
			}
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

async function loadModulesFromS3(
	s3Config: S3Config,
	basePath: string,
	s3HttpsService?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
	s3HttpService?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): Promise<Record<string, { js?: string; cjs?: string }>> {
	const modules: Record<string, { js?: string; cjs?: string }> = {};
	const s3Client = createS3Client(s3Config, s3HttpsService, s3HttpService);

	const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;

	let objects;
	try {
		objects = await s3Client.listObjects("/", prefix);
		// eslint-disable-next-line no-console
		console.log("listObjects success, count:", objects?.length);
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error(
			"listObjects error:",
			error,
			"message:",
			(error as Error)?.message,
			"stack:",
			(error as Error)?.stack,
		);
		throw error;
	}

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
				if (obj.Key.endsWith(".cjs")) {
					modules[obj.Key] = { cjs: content };
				} else if (obj.Key.endsWith(".js") || obj.Key.endsWith(".mjs")) {
					modules[obj.Key] = { js: content };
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
	env?: S3EnvBindings,
): Promise<Record<string, { js?: string; cjs?: string }>> {
	const s3Config = env ? getS3Config(env) : null;

	if (s3Config) {
		return await loadModulesFromS3(s3Config, basePath, env?.s3, env?.s3Http);
	}

	return await loadModulesFromFilesBinding(filesBinding, basePath);
}
