/**
 * File Storage types: object storage for workers with an S3-style API.
 */

/** Values put() accepts. Strings are stored as UTF-8. */
export type FileStorageValue =
	| string
	| ArrayBuffer
	| ArrayBufferView
	| Blob
	| ReadableStream
	| null;

export interface FileStorageHttpMetadata {
	/** MIME type. Defaults to the Blob's type or "application/octet-stream". */
	contentType?: string;
	/** Stored with the file; signed URL downloads cap it to the URL's lifetime. */
	cacheControl?: string;
	contentDisposition?: string;
}

/**
 * Options for putting a file into storage.
 */
export interface FileStoragePutOptions extends FileStorageHttpMetadata {
	/** The same fields, grouped. Top-level fields take precedence. */
	httpMetadata?: FileStorageHttpMetadata;
	/** Up to 2 KB of string pairs stored with the object. */
	customMetadata?: Record<string, string>;
	/**
	 * Length of a ReadableStream value. With it the upload streams in one
	 * request; without it, it is sent in 8 MiB parts.
	 */
	size?: number;
	/** `{ etagDoesNotMatch: "*" }` stores only if the key is free; put() then returns null. */
	onlyIf?: { etagDoesNotMatch?: string };
}

export type FileStorageRange =
	| { offset: number; length?: number }
	| { offset?: number; length: number }
	| { suffix: number };

export interface FileStorageGetOptions {
	/** Read part of the object. */
	range?: FileStorageRange;
	/**
	 * Conditional read. When the condition fails, get() returns the object's
	 * metadata without a body.
	 */
	onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
}

/**
 * Options for listing files in storage.
 */
export interface FileStorageListOptions {
	/** Only return keys that start with this prefix. */
	prefix?: string;
	/** Maximum number of keys to return, 1–1000. Defaults to 1000. */
	limit?: number;
	/** `cursor` from a previous truncated result. */
	cursor?: string;
	/** Group keys by this character, e.g. "/", into `delimitedPrefixes`. */
	delimiter?: string;
}

/** Metadata of a stored file, returned by put(), head() and list(). */
export interface FileStorageObject {
	key: string;
	/** Same as `etag`. */
	version: string;
	/** Size in bytes. */
	size: number;
	etag: string;
	/** The etag in quotes, for an `ETag` header. */
	httpEtag: string;
	uploaded: Date;
	/** The MIME type. Not included in list() results. */
	contentType?: string;
	httpMetadata: FileStorageHttpMetadata;
	customMetadata: Record<string, string>;
	/** Copies the stored HTTP metadata onto response headers. */
	writeHttpMetadata: (headers: Headers) => void;
}

/** A stored file with its contents, returned by get(). */
export interface FileStorageObjectBody extends FileStorageObject {
	contentType: string;
	/** The contents as a stream; pass it to `new Response()` to serve the file. */
	body: ReadableStream;
	bodyUsed: boolean;
	/** The bytes read when `range` was set. */
	range?: { offset: number; length: number };
	arrayBuffer: () => Promise<ArrayBuffer>;
	bytes: () => Promise<Uint8Array>;
	text: () => Promise<string>;
	json: <T = unknown>() => Promise<T>;
	blob: () => Promise<Blob>;
}

/** @deprecated Use the entries of `FileStorageListResult.objects`. */
export interface FileStorageKey {
	key: string;
	size: number;
	contentType?: string;
}

/**
 * Result of a list() operation.
 */
export interface FileStorageListResult {
	objects: FileStorageObject[];
	/** True when more keys match; pass `cursor` to the next call. */
	truncated: boolean;
	cursor?: string;
	/** Key groups below `prefix` when `delimiter` is set. */
	delimitedPrefixes: string[];
	/** @deprecated Use `objects`. */
	keys: FileStorageKey[];
}

export interface FileStorageSignedUrlOptions {
	/** GET downloads (the default); PUT uploads. */
	method?: "GET" | "PUT";
	/**
	 * Seconds until the URL expires: up to 7 days for GET (default 1 hour), up
	 * to 1 hour for PUT (default 15 minutes). Rounded up to the next 5 minutes.
	 */
	expiresIn?: number;
	/**
	 * PUT: the Content-Type the upload must send. Without it, uploads of
	 * HTML, XHTML, SVG and XML are rejected.
	 */
	contentType?: string;
	/** PUT: the largest upload accepted, capped by the binding's limit. */
	maxSize?: number;
	/**
	 * PUT: allow the upload to replace an existing file. By default a signed
	 * upload only creates the file, so it can't be replayed to overwrite it.
	 */
	overwrite?: boolean;
	/** GET: `attachment` (the default) downloads; `inline` lets browsers display it. */
	contentDisposition?: "attachment" | "inline";
	/** GET: file name for the download. Defaults to the key's last segment. */
	filename?: string;
}

export interface FileStorageSignedUrl {
	url: string;
	method: "GET" | "PUT";
	expiresAt: Date;
	/** Headers the request must send (Content-Type for a typed PUT). */
	headers: Record<string, string>;
}

/**
 * File storage binding: put, get, head, delete and list objects, and hand out
 * signed URLs for direct downloads and uploads.
 */
export interface FileStorageBinding {
	/**
	 * Store a file.
	 * @param key - The file key (path), up to 1024 bytes.
	 * @param value - The contents.
	 */
	put: (
		key: string,
		value: FileStorageValue,
		options?: FileStoragePutOptions,
	) => Promise<FileStorageObject | null>;

	/**
	 * Get a file, or null if it does not exist. With `onlyIf`, a failed
	 * condition returns the metadata without a body.
	 */
	get: {
		(
			key: string,
			options?: Omit<FileStorageGetOptions, "onlyIf">,
		): Promise<FileStorageObjectBody | null>;
		(
			key: string,
			options: FileStorageGetOptions,
		): Promise<FileStorageObjectBody | FileStorageObject | null>;
	};

	/** Get a file's metadata without its contents, or null. */
	head: (key: string) => Promise<FileStorageObject | null>;

	/** Delete one file or up to 1000 at once. Missing keys are ignored. */
	delete: (keys: string | string[]) => Promise<void>;

	/** List files in key order. */
	list: (options?: FileStorageListOptions) => Promise<FileStorageListResult>;

	/** A URL that downloads or uploads one file without going through the worker. */
	createSignedUrl: (
		key: string,
		options?: FileStorageSignedUrlOptions,
	) => Promise<FileStorageSignedUrl>;
}
