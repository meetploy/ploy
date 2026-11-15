/**
 * Vector SQL functions with libSQL semantics.
 *
 * Deployed databases run on libSQL, which ships `vector32()`,
 * `vector_extract()`, `vector_distance_cos()` and friends natively. Plain
 * SQLite (the DB service's basic storage mode and the local emulator) does
 * not, so both register these implementations on every connection. They use
 * libSQL's binary format (little-endian float32, or float64 followed by a
 * type byte), its float32 arithmetic and its error messages, so the same SQL
 * returns the same rows locally and in production.
 */

const VECTOR_TYPE_F32 = 1;
const VECTOR_TYPE_F64 = 2;

type VectorType = typeof VECTOR_TYPE_F32 | typeof VECTOR_TYPE_F64;

interface Vector {
	type: VectorType;
	values: Float32Array | Float64Array;
}

export type VectorSqlValue = Uint8Array | string | number | null;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const FLOAT_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function sqlTypeName(value: unknown): string {
	if (value === null || value === undefined) {
		return "NULL";
	}
	if (
		typeof value === "bigint" ||
		(typeof value === "number" && Number.isInteger(value))
	) {
		return "INTEGER";
	}
	return typeof value === "number" ? "FLOAT" : typeof value;
}

/** libSQL's limit on vector dimensions. */
export const MAX_VECTOR_DIMENSIONS = 65536;

function assertDimensions(dimensions: number): void {
	if (dimensions > MAX_VECTOR_DIMENSIONS) {
		throw new Error(`vector: max size exceeded ${MAX_VECTOR_DIMENSIONS}`);
	}
}

function createValues(type: VectorType, length: number) {
	return type === VECTOR_TYPE_F32
		? new Float32Array(length)
		: new Float64Array(length);
}

function parseText(text: string, type: VectorType): Vector {
	const trimmed = text.trim();
	if (!trimmed.startsWith("[")) {
		throw new Error("vector: must start with '['");
	}
	if (!trimmed.endsWith("]")) {
		throw new Error("vector: must end with ']'");
	}
	const body = trimmed.slice(1, -1).trim();
	const tokens = body === "" ? [] : body.split(",");
	assertDimensions(tokens.length);
	const values = createValues(type, tokens.length);
	tokens.forEach((token, index) => {
		const value = token.trim();
		if (!FLOAT_PATTERN.test(value)) {
			throw new Error(`vector: invalid float at position ${index}: '${value}'`);
		}
		values[index] = Number(value);
	});
	return { type, values };
}

function parseBlob(bytes: Uint8Array): Vector {
	let type: number = VECTOR_TYPE_F32;
	let length = bytes.byteLength;
	if (length % 2 === 1) {
		type = bytes[length - 1];
		length -= 1;
	}
	const width = type === VECTOR_TYPE_F32 ? 4 : type === VECTOR_TYPE_F64 ? 8 : 0;
	if (width === 0 || length % width !== 0) {
		throw new Error(`vector: unexpected binary type: ${type}`);
	}
	assertDimensions(length / width);
	if (LITTLE_ENDIAN) {
		// Search scans every row, so read the floats in place instead of
		// decoding them one by one; copy only when the blob is misaligned.
		const source =
			bytes.byteOffset % width === 0 ? bytes : bytes.slice(0, length);
		return {
			type: type as VectorType,
			values:
				width === 4
					? new Float32Array(source.buffer, source.byteOffset, length / 4)
					: new Float64Array(source.buffer, source.byteOffset, length / 8),
		};
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, length);
	const values = createValues(type as VectorType, length / width);
	for (let index = 0; index < values.length; index++) {
		values[index] =
			width === 4
				? view.getFloat32(index * 4, true)
				: view.getFloat64(index * 8, true);
	}
	return { type: type as VectorType, values };
}

function toVector(value: unknown, textType: VectorType): Vector {
	if (typeof value === "string") {
		return parseText(value, textType);
	}
	if (value instanceof ArrayBuffer) {
		return parseBlob(new Uint8Array(value));
	}
	if (value instanceof Uint8Array) {
		return parseBlob(value);
	}
	throw new Error(
		`vector: unexpected value type: got ${sqlTypeName(value)}, expected TEXT or BLOB`,
	);
}

function serialize(type: VectorType, values: ArrayLike<number>): Uint8Array {
	const width = type === VECTOR_TYPE_F32 ? 4 : 8;
	const bytes = new Uint8Array(
		values.length * width + (type === VECTOR_TYPE_F32 ? 0 : 1),
	);
	const view = new DataView(bytes.buffer);
	for (let index = 0; index < values.length; index++) {
		if (width === 4) {
			view.setFloat32(index * 4, values[index], true);
		} else {
			view.setFloat64(index * 8, values[index], true);
		}
	}
	if (type === VECTOR_TYPE_F64) {
		bytes[bytes.length - 1] = VECTOR_TYPE_F64;
	}
	return bytes;
}

/** C's `%g`, which libSQL uses to print vector elements. */
function formatFloat(value: number): string {
	if (value === 0) {
		return "0";
	}
	if (!Number.isFinite(value)) {
		return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
	}
	const [mantissa, exponentText] = value.toExponential(5).split("e");
	const exponent = Number(exponentText);
	const strip = (text: string) =>
		text.includes(".") ? text.replace(/\.?0+$/, "") : text;
	if (exponent < -4 || exponent >= 6) {
		const sign = exponent < 0 ? "-" : "+";
		return `${strip(mantissa)}e${sign}${String(Math.abs(exponent)).padStart(2, "0")}`;
	}
	return strip(value.toFixed(5 - exponent));
}

function vectorPair(left: unknown, right: unknown): [Vector, Vector] {
	const a = toVector(left, VECTOR_TYPE_F32);
	const b = toVector(right, VECTOR_TYPE_F32);
	if (a.type !== b.type) {
		throw new Error(
			`vector_distance: vectors must have the same type: ${a.type} != ${b.type}`,
		);
	}
	if (a.values.length !== b.values.length) {
		throw new Error(
			`vector_distance: vectors must have the same length: ${a.values.length} != ${b.values.length}`,
		);
	}
	return [a, b];
}

function finiteOrNull(value: number): number | null {
	return Number.isNaN(value) ? null : value;
}

function vectorConvert(value: unknown, type: VectorType): Uint8Array {
	const vector = toVector(value, type);
	return serialize(type, vector.values);
}

export function vectorDistanceCos(
	left: unknown,
	right: unknown,
): number | null {
	const [{ type, values: a }, { values: b }] = vectorPair(left, right);
	let dot = 0;
	let normA = 0;
	let normB = 0;
	// libSQL accumulates float32 vectors in float32 and reports the distance
	// as float32 for both element types.
	if (type === VECTOR_TYPE_F32) {
		const fround = Math.fround;
		for (let index = 0; index < a.length; index++) {
			const x = a[index];
			const y = b[index];
			dot = fround(dot + fround(x * y));
			normA = fround(normA + fround(x * x));
			normB = fround(normB + fround(y * y));
		}
	} else {
		for (let index = 0; index < a.length; index++) {
			dot += a[index] * b[index];
			normA += a[index] * a[index];
			normB += b[index] * b[index];
		}
	}
	return finiteOrNull(Math.fround(1 - dot / Math.sqrt(normA * normB)));
}

export function vectorDistanceL2(left: unknown, right: unknown): number | null {
	const [{ type, values: a }, { values: b }] = vectorPair(left, right);
	let sum = 0;
	if (type === VECTOR_TYPE_F32) {
		const fround = Math.fround;
		for (let index = 0; index < a.length; index++) {
			const difference = fround(a[index] - b[index]);
			sum = fround(sum + fround(difference * difference));
		}
	} else {
		for (let index = 0; index < a.length; index++) {
			const difference = a[index] - b[index];
			sum += difference * difference;
		}
	}
	return finiteOrNull(Math.fround(Math.sqrt(sum)));
}

export function vectorExtract(value: unknown): string {
	const vector = toVector(value, VECTOR_TYPE_F32);
	return `[${Array.from(vector.values, formatFloat).join(",")}]`;
}

export function vector32(value: unknown): Uint8Array {
	return vectorConvert(value, VECTOR_TYPE_F32);
}

export function vector64(value: unknown): Uint8Array {
	return vectorConvert(value, VECTOR_TYPE_F64);
}

/** libSQL's vector functions, keyed by their SQL name. */
export const VECTOR_SQL_FUNCTIONS: Record<
	string,
	(...args: unknown[]) => VectorSqlValue
> = {
	vector: (value: unknown) => vector32(value),
	vector32: (value: unknown) => vector32(value),
	vector64: (value: unknown) => vector64(value),
	vector_extract: (value: unknown) => vectorExtract(value),
	vector_distance_cos: (left: unknown, right: unknown) =>
		vectorDistanceCos(left, right),
	vector_distance_l2: (left: unknown, right: unknown) =>
		vectorDistanceL2(left, right),
};

export interface SqlFunctionHost {
	function: (
		name: string,
		options: { deterministic: boolean },
		fn: (...args: unknown[]) => VectorSqlValue,
	) => unknown;
}

/**
 * Registers the vector functions on a better-sqlite3 or node:sqlite
 * connection. Deterministic, so SQLite evaluates `vector32(?)` once per query
 * instead of once per scanned row.
 */
export function registerVectorFunctions(db: SqlFunctionHost): void {
	for (const [name, fn] of Object.entries(VECTOR_SQL_FUNCTIONS)) {
		db.function(name, { deterministic: true }, fn);
	}
}

/**
 * libSQL's approximate vector index cannot be reproduced on plain SQLite, so a
 * query that relies on it would pass in production and fail locally. Reject it
 * everywhere and point at exact search instead.
 */
const UNSUPPORTED_VECTOR_INDEX_PATTERN =
	/\b(libsql_vector_idx|vector_top_k)\s*\(/i;

export function findUnsupportedVectorFunction(query: string): string | null {
	return UNSUPPORTED_VECTOR_INDEX_PATTERN.exec(query)?.[1] ?? null;
}
