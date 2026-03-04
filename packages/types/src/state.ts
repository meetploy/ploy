/**
 * State Types
 * These types provide a Ploy-compatible interface for durable key-value state storage.
 */

/**
 * MongoDB-style update document for atomic partial updates to JSON values.
 * Fields use dot notation (e.g. "nested.field", "queue.0.text").
 */
export interface StateUpdateDoc {
	/** Set fields to the given values. Creates the path if it doesn't exist. */
	$set?: Record<string, unknown>;
	/** Remove fields. Values are ignored (convention: use `""` or `true`). */
	$unset?: Record<string, unknown>;
	/** Increment numeric fields by the given amount. Missing fields default to 0. */
	$inc?: Record<string, number>;
	/** Append a value to an array field. */
	$push?: Record<string, unknown>;
	/** Remove from an array: -1 removes the first element, 1 removes the last. */
	$pop?: Record<string, 1 | -1>;
}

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

	/**
	 * Apply atomic partial updates to a JSON value using MongoDB-style operators.
	 * Operations are applied in a single write — no read-modify-write cycle needed.
	 * @param key - The state key (must contain a valid JSON string).
	 * @param update - A MongoDB-style update document with operators ($set, $unset, $inc, $push, $pop).
	 */
	update: (key: string, update: StateUpdateDoc) => Promise<void>;
}
