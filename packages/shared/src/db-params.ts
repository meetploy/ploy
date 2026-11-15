/**
 * Bound parameters and result rows cross the DB service boundary as JSON,
 * which turns an `ArrayBuffer` into `{}` and a `Float32Array` into an object
 * keyed by index. Clients tag binary values as `{ __ploy_blob: <base64> }`
 * and the DB service turns them back into bytes before binding; blob columns
 * come back as arrays of byte values, the same shape D1 returns.
 *
 * encodeDbParam is embedded into the worker runtime code via
 * Function.prototype.toString(), so it must stay self-contained. The Next.js
 * package cannot depend on this package at runtime, so its build copies this
 * file to packages/nextjs/src/db-params.ts.
 */

export const DB_BLOB_PARAM_KEY = "__ploy_blob";

export function encodeDbParam(value: unknown): unknown {
	let bytes: Uint8Array | null = null;
	if (value instanceof ArrayBuffer) {
		bytes = new Uint8Array(value);
	} else if (ArrayBuffer.isView(value)) {
		bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (!bytes) {
		return value;
	}
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return { __ploy_blob: btoa(binary) };
}

export function encodeDbParams(values: unknown[]): unknown[] {
	return values.map((value) => encodeDbParam(value));
}

function isBlobParam(value: unknown): value is { __ploy_blob: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.keys(value).length === 1 &&
		typeof (value as Record<string, unknown>)[DB_BLOB_PARAM_KEY] === "string"
	);
}

/**
 * Restores tagged blobs to bytes. An array is bound as its JSON text, so
 * `vector32(?)` accepts a plain `number[]` embedding as well as a
 * `Float32Array`.
 */
export function decodeDbParams(
	params: unknown[] | undefined,
): unknown[] | undefined {
	return params?.map((value) => {
		if (isBlobParam(value)) {
			const binary = atob(value.__ploy_blob);
			const bytes = new Uint8Array(binary.length);
			for (let index = 0; index < binary.length; index++) {
				bytes[index] = binary.charCodeAt(index);
			}
			return bytes;
		}
		if (Array.isArray(value)) {
			return JSON.stringify(value);
		}
		return value;
	});
}

function normalizeDbValue(value: unknown): unknown {
	if (value instanceof ArrayBuffer) {
		return Array.from(new Uint8Array(value));
	}
	if (ArrayBuffer.isView(value)) {
		return Array.from(
			new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
		);
	}
	return value;
}

/** Blob columns become arrays of byte values, as D1 returns them. */
export function normalizeDbRows<T>(rows: T[]): T[] {
	return rows.map((row) => {
		if (typeof row !== "object" || row === null) {
			return row;
		}
		let normalized: Record<string, unknown> | null = null;
		for (const [key, value] of Object.entries(row)) {
			const next = normalizeDbValue(value);
			if (next !== value) {
				normalized ??= { ...(row as Record<string, unknown>) };
				normalized[key] = next;
			}
		}
		return (normalized ?? row) as T;
	});
}

/** encodeDbParam as plain JS, for the worker runtime code strings. */
export const DB_PARAMS_RUNTIME_CODE = `var encodeDbParam = ${encodeDbParam.toString()};`;
