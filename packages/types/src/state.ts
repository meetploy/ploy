/**
 * State Types
 * These types provide a Ploy-compatible interface for durable key-value state storage.
 */

/**
 * An atomic update operation applied to a JSON value stored in state.
 * Paths use SQLite JSON path syntax (e.g. "$.field", "$.nested.obj", "$.array[0]").
 */
export type StateUpdateOperation =
	| {
			/** Set a value at the given JSON path. Creates the path if it doesn't exist. */
			op: "set";
			path: string;
			value: unknown;
	  }
	| {
			/** Remove the value at the given JSON path. */
			op: "remove";
			path: string;
	  }
	| {
			/** Append a value to an array at the given JSON path. */
			op: "append";
			path: string;
			value: unknown;
	  };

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
	 * Apply one or more atomic update operations to a JSON value in state.
	 * Operations are applied sequentially in a single write — no read-modify-write cycle needed.
	 * @param key - The state key (must contain a valid JSON string).
	 * @param operations - The update operations to apply.
	 */
	update: (key: string, operations: StateUpdateOperation[]) => Promise<void>;
}
