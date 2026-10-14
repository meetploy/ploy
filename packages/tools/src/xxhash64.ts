const PRIME64_1 = 11400714785074694791n;
const PRIME64_2 = 14029467366897019727n;
const PRIME64_3 = 1609587929392839161n;
const PRIME64_4 = 9650029242287828579n;
const PRIME64_5 = 2870177450012600261n;
const MASK64 = 0xffffffffffffffffn;

function rotl(value: bigint, bits: bigint): bigint {
	return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function round(acc: bigint, input: bigint): bigint {
	acc = (acc + input * PRIME64_2) & MASK64;
	acc = rotl(acc, 31n);
	return (acc * PRIME64_1) & MASK64;
}

function mergeRound(acc: bigint, value: bigint): bigint {
	acc ^= round(0n, value);
	return (acc * PRIME64_1 + PRIME64_4) & MASK64;
}

function read64(view: DataView, offset: number): bigint {
	return view.getBigUint64(offset, true);
}

function read32(view: DataView, offset: number): bigint {
	return BigInt(view.getUint32(offset, true));
}

/**
 * XXH64 of a byte buffer, bit-exact with github.com/cespare/xxhash (the
 * implementation Caddy and caddy-lb-spread use for rendezvous hashing).
 */
export function xxhash64(input: Uint8Array | string, seed = 0n): bigint {
	const bytes =
		typeof input === "string" ? new TextEncoder().encode(input) : input;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const length = bytes.byteLength;
	let offset = 0;
	let h: bigint;

	if (length >= 32) {
		let v1 = (seed + PRIME64_1 + PRIME64_2) & MASK64;
		let v2 = (seed + PRIME64_2) & MASK64;
		let v3 = seed & MASK64;
		let v4 = (seed - PRIME64_1) & MASK64;

		const limit = length - 32;
		do {
			v1 = round(v1, read64(view, offset));
			v2 = round(v2, read64(view, offset + 8));
			v3 = round(v3, read64(view, offset + 16));
			v4 = round(v4, read64(view, offset + 24));
			offset += 32;
		} while (offset <= limit);

		h = (rotl(v1, 1n) + rotl(v2, 7n) + rotl(v3, 12n) + rotl(v4, 18n)) & MASK64;
		h = mergeRound(h, v1);
		h = mergeRound(h, v2);
		h = mergeRound(h, v3);
		h = mergeRound(h, v4);
	} else {
		h = (seed + PRIME64_5) & MASK64;
	}

	h = (h + BigInt(length)) & MASK64;

	while (offset + 8 <= length) {
		h ^= round(0n, read64(view, offset));
		h = (rotl(h, 27n) * PRIME64_1 + PRIME64_4) & MASK64;
		offset += 8;
	}

	if (offset + 4 <= length) {
		h ^= (read32(view, offset) * PRIME64_1) & MASK64;
		h = (rotl(h, 23n) * PRIME64_2 + PRIME64_3) & MASK64;
		offset += 4;
	}

	while (offset < length) {
		h ^= (BigInt(bytes[offset]) * PRIME64_5) & MASK64;
		h = (rotl(h, 11n) * PRIME64_1) & MASK64;
		offset += 1;
	}

	h ^= h >> 33n;
	h = (h * PRIME64_2) & MASK64;
	h ^= h >> 29n;
	h = (h * PRIME64_3) & MASK64;
	h ^= h >> 32n;

	return h;
}
