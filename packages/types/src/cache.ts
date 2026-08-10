/**
 * Cache Types
 * These types provide a Ploy-compatible interface for Redis-backed ephemeral
 * key-value caching with optional TTL expiry.
 */

export interface CacheSetOptions {
	/** Time-to-live in seconds. Omit for no expiry. */
	ttl?: number;
}

/**
 * Cache binding interface for Redis-backed ephemeral key-value storage.
 * Values are namespaced per organization and cache resource.
 */
export interface CacheBinding {
	/**
	 * Read a value from the cache.
	 * @param key - The cache key.
	 * @returns The stored string value, or `null` if missing or expired.
	 */
	get: (key: string) => Promise<string | null>;

	/**
	 * Write a value to the cache. Overwrites any existing value for the key.
	 * @param key - The cache key.
	 * @param value - The value to store.
	 * @param options - Optional settings, including `ttl` (seconds).
	 */
	set: (key: string, value: string, options?: CacheSetOptions) => Promise<void>;
}
