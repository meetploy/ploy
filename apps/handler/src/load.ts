import { S3mini } from "@steebchen/s3mini";

import { formatError } from "@/error.js";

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
				typeof url === "string" ? url : (url as any).url || url.toString();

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

async function loadModulesFromS3(
	s3Config: S3Config,
	basePath: string,
	s3Service?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	},
): Promise<
	Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer; text?: string }
	>
> {
	const modules: Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer; text?: string }
	> = {};
	const s3Client = createS3Client(s3Config, s3Service);

	const prefix = basePath.endsWith("/") ? basePath : `${basePath}/`;

	// Load the bundled worker.js file directly, fallback to index.js for simple workers
	let workerKey = `${prefix}worker.js`;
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
			console.error("Failed to load worker.js and index.js:", formattedError);
			throw new Error(
				`Failed to load bundled worker (tried worker.js and index.js): ${formattedError.message}`,
			);
		}
	}

	if (!content) {
		throw new Error(
			`Worker file not found at ${prefix} (tried worker.js and index.js)`,
		);
	}

	modules[workerKey] = { js: content };

	// Load all additional modules (WASM, SQL, JSON) in the deployment directory
	try {
		const objects = await s3Client.listObjects("/", prefix);

		if (objects) {
			for (const obj of objects) {
				if (!obj.Key) {
					continue;
				}

				// Match WASM files - must end with .wasm (not .wasm.map or other extensions)
				// This includes both simple names (resvg.wasm) and hashed names (77d9f...-resvg.wasm)
				if (obj.Key.endsWith(".wasm")) {
					try {
						const response = await s3Client.getObjectResponse(obj.Key);
						if (response) {
							const wasmContent = await response.arrayBuffer();
							// Register the WASM module with 'data' property as ArrayBuffer
							// workerd expects 'data' for binary modules, not 'wasm'
							modules[obj.Key] = { data: wasmContent };
							// Also register with ?module suffix for import compatibility
							modules[`${obj.Key}?module`] = { data: wasmContent };
							// eslint-disable-next-line no-console
							console.log(
								`Loaded WASM module: ${obj.Key}, size: ${wasmContent.byteLength}`,
							);
						}
					} catch (error) {
						const formattedError = formatError(error);
						// eslint-disable-next-line no-console
						console.error(
							`Failed to load WASM file ${obj.Key}:`,
							formattedError,
						);
					}
				}

				// Match text files (.sql, .json in migrations folder) for drizzle migrations
				// These are bundled by wrangler with find_additional_modules and need to be
				// available at /bundle path for fs.readFileSync
				if (
					obj.Key.includes("/migrations/") &&
					(obj.Key.endsWith(".sql") || obj.Key.endsWith(".json"))
				) {
					try {
						const textContent = await s3Client.getObject(obj.Key);
						if (textContent) {
							// Extract relative path by removing the S3 prefix
							// e.g., sites/proj123/deploy456/migrations/0000_xxx.sql -> migrations/0000_xxx.sql
							const relativePath = obj.Key.replace(prefix, "");
							// Register as text module (text property for workerd VFS)
							// workerd will make this available at /bundle/{relative-path}
							modules[relativePath] = { text: textContent };
							// eslint-disable-next-line no-console
							console.log(
								`Loaded migration file: ${relativePath}, size: ${textContent.length}`,
							);
						}
					} catch (error) {
						const formattedError = formatError(error);
						// eslint-disable-next-line no-console
						console.error(
							`Failed to load migration file ${obj.Key}:`,
							formattedError,
						);
					}
				}
			}
		}
	} catch (error) {
		const formattedError = formatError(error);
		// eslint-disable-next-line no-console
		console.error("Failed to list additional modules:", formattedError);
	}

	return modules;
}

export async function loadModulesFromFiles(
	basePath: string,
	env: S3EnvBindings,
): Promise<
	Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer; text?: string }
	>
> {
	const s3Config = getS3Config(env);

	if (!s3Config) {
		throw new Error("S3 configuration is required");
	}

	return await loadModulesFromS3(s3Config, basePath, env.s3);
}
