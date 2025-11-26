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
): Promise<Record<string, { js?: string; cjs?: string; data?: ArrayBuffer }>> {
	const modules: Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer }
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
			// eslint-disable-next-line no-console
			console.error(
				"Failed to load worker.js and index.js:",
				error,
				"message:",
				(error as Error)?.message,
				"stack:",
				(error as Error)?.stack,
			);
			throw new Error(
				`Failed to load bundled worker (tried worker.js and index.js): ${(error as Error)?.message || error}`,
			);
		}
	}

	if (!content) {
		throw new Error(
			`Worker file not found at ${prefix} (tried worker.js and index.js)`,
		);
	}

	modules[workerKey] = { js: content };

	// Load all WASM files in the deployment directory
	try {
		const objects = await s3Client.listObjects("/", prefix);

		if (objects) {
			for (const obj of objects) {
				// Match WASM files - must end with .wasm (not .wasm.map or other extensions)
				// This includes both simple names (resvg.wasm) and hashed names (77d9f...-resvg.wasm)
				if (obj.Key && obj.Key.endsWith(".wasm")) {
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
						// eslint-disable-next-line no-console
						console.error(`Failed to load WASM file ${obj.Key}:`, error);
					}
				}
			}
		}
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("Failed to list WASM files:", error);
	}

	return modules;
}

async function loadModulesFromFilesBinding(
	filesBinding: FilesBinding,
	basePath: string,
): Promise<Record<string, { js?: string; cjs?: string; data?: ArrayBuffer }>> {
	const modules: Record<
		string,
		{ js?: string; cjs?: string; data?: ArrayBuffer }
	> = {};

	// Load the bundled worker.js file directly, fallback to index.js for simple workers
	let workerPath = `${basePath}worker.js`;
	let fileResponse = await filesBinding.fetch("http://dummy/" + workerPath);

	if (!fileResponse.ok) {
		// Fallback to index.js for simple workers
		workerPath = `${basePath}index.js`;
		fileResponse = await filesBinding.fetch("http://dummy/" + workerPath);
	}

	if (!fileResponse.ok) {
		throw new Error(
			`Failed to load bundled worker (tried worker.js and index.js) at ${basePath}: ${fileResponse.status} ${fileResponse.statusText}`,
		);
	}

	const content = await fileResponse.text();
	const modulePath = workerPath.startsWith("/")
		? workerPath.substring(1)
		: workerPath;

	modules[modulePath] = { js: content };

	// Try to load WASM files by checking common patterns
	// We need to scan the directory for .wasm files
	try {
		// Try to list files in the directory using the fetch API
		// This is a bit tricky with the files binding, so we'll parse the worker.js
		// to find WASM imports
		const wasmImports = content.match(/["']([^"']+\.wasm(\?[^"']*)?)["']/g);

		if (wasmImports) {
			for (const wasmImport of wasmImports) {
				// Extract the actual path from the quoted string (including ?module if present)
				const fullImportPath = wasmImport.slice(1, -1);
				const wasmPath = fullImportPath.split("?")[0];

				// Try to load the WASM file
				const fullWasmPath = `${basePath}${wasmPath}`;
				try {
					const wasmResponse = await filesBinding.fetch(
						"http://dummy/" + fullWasmPath,
					);
					if (wasmResponse.ok) {
						const wasmContent = await wasmResponse.arrayBuffer();
						const wasmModulePath = fullWasmPath.startsWith("/")
							? fullWasmPath.substring(1)
							: fullWasmPath;
						// Register with 'data' property for binary modules
						modules[wasmModulePath] = { data: wasmContent };
						// Also register with the full import path (including ?module)
						const fullModulePath = `${basePath}${fullImportPath}`;
						const normalizedFullPath = fullModulePath.startsWith("/")
							? fullModulePath.substring(1)
							: fullModulePath;
						modules[normalizedFullPath] = { data: wasmContent };
					}
				} catch (error) {
					// eslint-disable-next-line no-console
					console.error(`Failed to load WASM file ${fullWasmPath}:`, error);
				}
			}
		}
	} catch (error) {
		// eslint-disable-next-line no-console
		console.error("Failed to parse WASM imports:", error);
	}

	return modules;
}

export async function loadModulesFromFiles(
	filesBinding: FilesBinding,
	basePath: string,
	env?: S3EnvBindings,
): Promise<Record<string, { js?: string; cjs?: string; data?: ArrayBuffer }>> {
	const s3Config = env ? getS3Config(env) : null;

	if (s3Config) {
		return await loadModulesFromS3(s3Config, basePath, env?.s3);
	}

	return await loadModulesFromFilesBinding(filesBinding, basePath);
}
