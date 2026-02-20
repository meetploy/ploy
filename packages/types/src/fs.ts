/**
 * File Storage Types
 * These types provide a Ploy-compatible interface for S3/R2-like file storage operations.
 */

/**
 * Options for putting a file into storage.
 */
export interface FileStoragePutOptions {
	/**
	 * The MIME type of the file (e.g., "image/png", "application/json").
	 * Defaults to "application/octet-stream" if not specified.
	 */
	contentType?: string;
}

/**
 * Options for listing files in storage.
 */
export interface FileStorageListOptions {
	/**
	 * Only return keys that start with this prefix.
	 */
	prefix?: string;
	/**
	 * Maximum number of keys to return. Defaults to 1000.
	 */
	limit?: number;
}

/**
 * Metadata about a stored file returned by get().
 */
export interface FileStorageObject {
	/** The raw file contents as a string. */
	body: string;
	/** The MIME type of the file. */
	contentType: string;
	/** The size of the file in bytes. */
	size: number;
}

/**
 * Metadata about a stored file returned by list().
 */
export interface FileStorageKey {
	/** The file key (path). */
	key: string;
	/** The size of the file in bytes. */
	size: number;
	/** The MIME type of the file. */
	contentType: string;
}

/**
 * Result of a list() operation.
 */
export interface FileStorageListResult {
	keys: FileStorageKey[];
}

/**
 * File storage binding interface for put/get/delete/list operations.
 * Values are stored as strings. For binary data, use base64 encoding.
 */
export interface FileStorageBinding {
	/**
	 * Store a file in storage.
	 * @param key - The file key (path).
	 * @param value - The file contents as a string.
	 * @param options - Optional metadata such as content type.
	 */
	put: (
		key: string,
		value: string,
		options?: FileStoragePutOptions,
	) => Promise<void>;

	/**
	 * Get a file from storage.
	 * @param key - The file key (path).
	 * @returns The file object with body, contentType, and size, or null if not found.
	 */
	get: (key: string) => Promise<FileStorageObject | null>;

	/**
	 * Delete a file from storage.
	 * @param key - The file key (path) to delete.
	 */
	delete: (key: string) => Promise<void>;

	/**
	 * List files in storage.
	 * @param options - Optional prefix filter and limit.
	 * @returns Object containing an array of file keys with metadata.
	 */
	list: (options?: FileStorageListOptions) => Promise<FileStorageListResult>;
}
