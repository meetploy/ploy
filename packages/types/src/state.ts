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

export type KVNamespaceGetOptions = "text" | "json" | "arrayBuffer" | "stream";

export interface KVNamespaceGetMethodOptions {
	type?: KVNamespaceGetOptions;
	cacheTtl?: number;
}

export interface KVNamespacePutOptions<Metadata = unknown> {
	expiration?: number;
	expirationTtl?: number;
	metadata?: Metadata | null;
}

export interface KVNamespaceListOptions {
	prefix?: string;
	limit?: number;
	cursor?: string;
}

export interface KVNamespaceListKey<Metadata = unknown> {
	name: string;
	expiration?: number;
	metadata?: Metadata | null;
}

export interface KVNamespaceListResult<Metadata = unknown> {
	keys: KVNamespaceListKey<Metadata>[];
	list_complete: boolean;
	cursor?: string;
}

export interface KVNamespaceGetWithMetadataResult<
	Value = unknown,
	Metadata = unknown,
> {
	value: Value | null;
	metadata: Metadata | null;
}

/**
 * Cloudflare Workers KV-compatible namespace interface.
 */
export interface KVNamespace<Metadata = unknown> {
	get: ((
		key: string,
		type?: "text" | KVNamespaceGetMethodOptions,
	) => Promise<string | null>) &
		(<T>(
			key: string,
			type: "json" | (KVNamespaceGetMethodOptions & { type: "json" }),
		) => Promise<T | null>) &
		((
			key: string,
			type:
				| "arrayBuffer"
				| (KVNamespaceGetMethodOptions & { type: "arrayBuffer" }),
		) => Promise<ArrayBuffer | null>) &
		((
			key: string,
			type: "stream" | (KVNamespaceGetMethodOptions & { type: "stream" }),
		) => Promise<ReadableStream | null>) &
		((
			keys: string[],
			type?: "text" | KVNamespaceGetMethodOptions,
		) => Promise<Map<string, string | null>>) &
		(<T>(
			keys: string[],
			type: "json" | (KVNamespaceGetMethodOptions & { type: "json" }),
		) => Promise<Map<string, T | null>>) &
		((
			keys: string[],
			type:
				| "arrayBuffer"
				| (KVNamespaceGetMethodOptions & { type: "arrayBuffer" }),
		) => Promise<Map<string, ArrayBuffer | null>>) &
		((
			keys: string[],
			type: "stream" | (KVNamespaceGetMethodOptions & { type: "stream" }),
		) => Promise<Map<string, ReadableStream | null>>);

	getWithMetadata: ((
		key: string,
		type?: "text" | KVNamespaceGetMethodOptions,
	) => Promise<KVNamespaceGetWithMetadataResult<string, Metadata>>) &
		(<T>(
			key: string,
			type: "json" | (KVNamespaceGetMethodOptions & { type: "json" }),
		) => Promise<KVNamespaceGetWithMetadataResult<T, Metadata>>) &
		((
			key: string,
			type:
				| "arrayBuffer"
				| (KVNamespaceGetMethodOptions & { type: "arrayBuffer" }),
		) => Promise<KVNamespaceGetWithMetadataResult<ArrayBuffer, Metadata>>) &
		((
			key: string,
			type: "stream" | (KVNamespaceGetMethodOptions & { type: "stream" }),
		) => Promise<KVNamespaceGetWithMetadataResult<ReadableStream, Metadata>>);

	put: (
		key: string,
		value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
		options?: KVNamespacePutOptions<Metadata>,
	) => Promise<void>;

	delete: (key: string) => Promise<void>;

	list: (
		options?: KVNamespaceListOptions,
	) => Promise<KVNamespaceListResult<Metadata>>;
}

/**
 * State binding interface for durable key-value storage.
 * Extends the Cloudflare Workers KV surface with Ploy's `set()` and `update()`
 * helpers for string writes and JSON patch-style updates.
 */
export interface StateBinding<Metadata = unknown>
	extends KVNamespace<Metadata> {
	/**
	 * Set a value in state. Overwrites any existing value for the key.
	 * @param key - The state key.
	 * @param value - The value to store.
	 */
	set: (key: string, value: string) => Promise<void>;

	/**
	 * Apply atomic partial updates to a JSON value using MongoDB-style operators.
	 * Operations are applied in a single write — no read-modify-write cycle needed.
	 * @param key - The state key (must contain a valid JSON string).
	 * @param update - A MongoDB-style update document with operators ($set, $unset, $inc, $push, $pop).
	 */
	update: (key: string, update: StateUpdateDoc) => Promise<void>;
}
