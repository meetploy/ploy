/**
 * State Types
 * These types provide a Ploy-compatible interface for durable key-value state storage.
 */

/**
 * State binding interface for get/set/delete operations.
 * Values are strings. No expiry — values persist until explicitly deleted.
 */
export interface StateBinding {
	/**
	 * Get a value from state.
	 * @param key - The state key.
	 * @returns The stored value, or null if not found.
	 */
	get: (key: string) => Promise<string | null>;

	/**
	 * Set a value in state. Overwrites any existing value for the key.
	 * @param key - The state key.
	 * @param value - The value to store.
	 */
	set: (key: string, value: string) => Promise<void>;

	/**
	 * Delete a value from state.
	 * @param key - The state key to delete.
	 */
	delete: (key: string) => Promise<void>;
}
