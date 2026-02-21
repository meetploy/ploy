/**
 * Cache Types
 * These types provide a Ploy-compatible interface for Redis cache operations.
 */

/**
 * Cache binding interface for get/set/delete operations.
 * Values are strings. TTL is required on set.
 */
export interface CacheBinding {
	/**
	 * Get a value from the cache.
	 * @param key - The cache key.
	 * @returns The cached value, or null if not found or expired.
	 */
	get: (key: string) => Promise<string | null>;

	/**
	 * Set a value in the cache with a required TTL.
	 * @param key - The cache key.
	 * @param value - The value to cache.
	 * @param opts - Options including required TTL in seconds.
	 */
	set: (key: string, value: string, opts: { ttl: number }) => Promise<void>;

	/**
	 * Delete a value from the cache.
	 * @param key - The cache key to delete.
	 */
	delete: (key: string) => Promise<void>;
}
