export const MODULE_PACK_OBJECT_NAME = "ploy-modules.pack.gz";

/**
 * Whether an object key has a `.` or `..` segment. The S3 client puts keys
 * into a URL path, which resolves those segments, so such a key would read an
 * object outside the deployment's own prefix.
 */
export function hasDotSegment(key: string): boolean {
	return key.split("/").some((segment) => segment === "." || segment === "..");
}

/**
 * The entrypoint a build manifest names, relative to the deployment's files.
 * A path with a `.` or `..` segment is ignored, as if none was named.
 */
export function manifestMainModule(mainModule: unknown): string | undefined {
	if (typeof mainModule !== "string") {
		return undefined;
	}
	const path = mainModule.replace(/^\.\//, "");
	return path && !hasDotSegment(path) ? path : undefined;
}

// The runtime refuses to load a dynamic worker whose combined module size
// exceeds this, so builds check against it before a deployment goes live.
export const MAX_DYNAMIC_WORKER_CODE_BYTES = 64 * 1024 * 1024;

// Headroom for the wrapper and runtime modules the handler adds at load time.
export const DYNAMIC_WORKER_RUNTIME_RESERVED_BYTES = 1024 * 1024;

const MODULE_PACK_MAGIC = "PLOYMOD1";
const MODULE_PACK_PREFIX_LENGTH = MODULE_PACK_MAGIC.length + 4;

export type ModulePackModuleType = "js" | "cjs" | "data";

export interface ModulePackModule {
	path: string;
	type: ModulePackModuleType;
	content: Uint8Array;
}

export interface ModulePack {
	entrypoint: string;
	handlers?: string;
	modules: ModulePackModule[];
}

/**
 * Keys the handler registers a binary module under. Wasm is registered again
 * as `<path>?module`, and the runtime counts every registration toward
 * MAX_DYNAMIC_WORKER_CODE_BYTES.
 */
export function dynamicWorkerBinaryModuleKeys(path: string): string[] {
	return path.endsWith(".wasm") ? [path, `${path}?module`] : [path];
}

/**
 * Bytes a module adds to the runtime's code size check: JS counts as the UTF-8
 * encoding of its decoded source, binary modules once per registered key.
 */
export function dynamicWorkerModuleCodeBytes(module: ModulePackModule): number {
	if (module.type === "data") {
		return (
			module.content.byteLength *
			dynamicWorkerBinaryModuleKeys(module.path).length
		);
	}
	return new TextEncoder().encode(new TextDecoder().decode(module.content))
		.byteLength;
}

interface ModulePackIndexEntry {
	path: string;
	type: ModulePackModuleType;
	offset: number;
	length: number;
}

interface ModulePackIndex {
	entrypoint: string;
	handlers?: string;
	modules: ModulePackIndexEntry[];
}

export interface WorkerJavaScriptModulePathOptions {
	path: string;
	entrypointPath: string;
	handlersPath: string;
	mainModule?: string;
}

function normalizeModulePath(modulePath?: string): string | null {
	if (!modulePath) {
		return null;
	}

	const normalizedPath = modulePath.replace(/^\.\//, "");
	return normalizedPath.length > 0 ? normalizedPath : null;
}

function isValidModulePath(modulePath: string): boolean {
	return (
		modulePath.length > 0 &&
		!modulePath.startsWith("/") &&
		!modulePath.split("/").includes("..")
	);
}

function isModulePackModuleType(value: unknown): value is ModulePackModuleType {
	return value === "js" || value === "cjs" || value === "data";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWorkerJavaScriptModulePath({
	path,
	entrypointPath,
	handlersPath,
	mainModule,
}: WorkerJavaScriptModulePathOptions): boolean {
	const isJavaScriptModule =
		(path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs")) &&
		!path.endsWith(".js.map");
	if (!isJavaScriptModule) {
		return false;
	}

	if (path === entrypointPath || path === handlersPath) {
		return false;
	}

	const normalizedMainModule = normalizeModulePath(mainModule);
	const isRootMainModule =
		normalizedMainModule !== null && !normalizedMainModule.includes("/");
	if (path.startsWith("assets/") && !isRootMainModule) {
		return false;
	}

	if (normalizedMainModule) {
		const lastSlashIndex = normalizedMainModule.lastIndexOf("/");
		if (
			lastSlashIndex >= 0 &&
			!path.startsWith(normalizedMainModule.slice(0, lastSlashIndex + 1))
		) {
			return false;
		}
	}

	return true;
}

export function encodeModulePack(pack: ModulePack): Uint8Array {
	if (!isValidModulePath(pack.entrypoint)) {
		throw new Error("Module pack entrypoint must be a relative module path");
	}
	if (pack.handlers && !isValidModulePath(pack.handlers)) {
		throw new Error("Module pack handlers must be a relative module path");
	}

	const seenPaths = new Set<string>();
	let payloadLength = 0;
	const indexEntries = pack.modules.map((module): ModulePackIndexEntry => {
		if (!isValidModulePath(module.path)) {
			throw new Error(`Invalid module pack path: ${module.path}`);
		}
		if (seenPaths.has(module.path)) {
			throw new Error(`Duplicate module pack path: ${module.path}`);
		}
		seenPaths.add(module.path);

		const entry = {
			path: module.path,
			type: module.type,
			offset: payloadLength,
			length: module.content.byteLength,
		};
		payloadLength += module.content.byteLength;
		return entry;
	});

	if (!seenPaths.has(pack.entrypoint)) {
		throw new Error("Module pack does not contain its entrypoint");
	}
	if (pack.handlers && !seenPaths.has(pack.handlers)) {
		throw new Error("Module pack does not contain its handlers module");
	}

	const index: ModulePackIndex = {
		entrypoint: pack.entrypoint,
		handlers: pack.handlers,
		modules: indexEntries,
	};
	const indexContent = new TextEncoder().encode(JSON.stringify(index));
	if (indexContent.byteLength > 0xffffffff) {
		throw new Error("Module pack index is too large");
	}

	const result = new Uint8Array(
		MODULE_PACK_PREFIX_LENGTH + indexContent.byteLength + payloadLength,
	);
	result.set(new TextEncoder().encode(MODULE_PACK_MAGIC), 0);
	new DataView(result.buffer).setUint32(
		MODULE_PACK_MAGIC.length,
		indexContent.byteLength,
	);
	result.set(indexContent, MODULE_PACK_PREFIX_LENGTH);

	let payloadOffset = MODULE_PACK_PREFIX_LENGTH + indexContent.byteLength;
	for (const module of pack.modules) {
		result.set(module.content, payloadOffset);
		payloadOffset += module.content.byteLength;
	}

	return result;
}

export function decodeModulePack(content: Uint8Array): ModulePack {
	if (content.byteLength < MODULE_PACK_PREFIX_LENGTH) {
		throw new Error("Module pack is truncated");
	}

	const magic = new TextDecoder().decode(
		content.subarray(0, MODULE_PACK_MAGIC.length),
	);
	if (magic !== MODULE_PACK_MAGIC) {
		throw new Error("Unsupported module pack format");
	}

	const indexLength = new DataView(
		content.buffer,
		content.byteOffset,
		content.byteLength,
	).getUint32(MODULE_PACK_MAGIC.length);
	const payloadOffset = MODULE_PACK_PREFIX_LENGTH + indexLength;
	if (payloadOffset > content.byteLength) {
		throw new Error("Module pack index is truncated");
	}

	let parsedIndex: unknown;
	try {
		parsedIndex = JSON.parse(
			new TextDecoder().decode(
				content.subarray(MODULE_PACK_PREFIX_LENGTH, payloadOffset),
			),
		);
	} catch {
		throw new Error("Module pack index is invalid JSON");
	}

	if (
		!isRecord(parsedIndex) ||
		typeof parsedIndex.entrypoint !== "string" ||
		!isValidModulePath(parsedIndex.entrypoint) ||
		(parsedIndex.handlers !== undefined &&
			(typeof parsedIndex.handlers !== "string" ||
				!isValidModulePath(parsedIndex.handlers))) ||
		!Array.isArray(parsedIndex.modules)
	) {
		throw new Error("Module pack index has an invalid shape");
	}

	const payload = content.subarray(payloadOffset);
	const seenPaths = new Set<string>();
	const modules = parsedIndex.modules.map((value): ModulePackModule => {
		if (
			!isRecord(value) ||
			typeof value.path !== "string" ||
			!isValidModulePath(value.path) ||
			!isModulePackModuleType(value.type) ||
			typeof value.offset !== "number" ||
			!Number.isSafeInteger(value.offset) ||
			value.offset < 0 ||
			typeof value.length !== "number" ||
			!Number.isSafeInteger(value.length) ||
			value.length < 0 ||
			value.offset + value.length > payload.byteLength
		) {
			throw new Error("Module pack contains an invalid module entry");
		}
		if (seenPaths.has(value.path)) {
			throw new Error(`Duplicate module pack path: ${value.path}`);
		}
		seenPaths.add(value.path);

		return {
			path: value.path,
			type: value.type,
			content: payload.subarray(value.offset, value.offset + value.length),
		};
	});

	if (!seenPaths.has(parsedIndex.entrypoint)) {
		throw new Error("Module pack does not contain its entrypoint");
	}
	if (parsedIndex.handlers && !seenPaths.has(parsedIndex.handlers)) {
		throw new Error("Module pack does not contain its handlers module");
	}

	return {
		entrypoint: parsedIndex.entrypoint,
		handlers: parsedIndex.handlers,
		modules,
	};
}
