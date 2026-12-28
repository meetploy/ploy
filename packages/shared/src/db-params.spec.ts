import { describe, expect, it } from "vitest";

import { validateStatement } from "./db-limits.js";
import {
	DB_PARAMS_RUNTIME_CODE,
	decodeDbParams,
	encodeDbParam,
	encodeDbParams,
	normalizeDbRows,
} from "./db-params.js";

describe("db params", () => {
	it("round-trips binary params through JSON", () => {
		const embedding = new Float32Array([0.25, -1, 3.5]);
		const wire = JSON.parse(
			JSON.stringify(
				encodeDbParams([
					embedding,
					embedding.buffer,
					new Uint8Array([1, 2, 3]),
					"text",
					7,
					null,
				]),
			),
		) as unknown[];

		const decoded = decodeDbParams(wire) ?? [];

		expect(new Float32Array((decoded[0] as Uint8Array).slice().buffer)).toEqual(
			embedding,
		);
		expect(new Float32Array((decoded[1] as Uint8Array).slice().buffer)).toEqual(
			embedding,
		);
		expect(decoded.slice(2)).toEqual([
			new Uint8Array([1, 2, 3]),
			"text",
			7,
			null,
		]);
	});

	it("encodes a view without the bytes outside it", () => {
		const bytes = new Uint8Array([9, 1, 2, 9]);
		expect(decodeDbParams([encodeDbParam(bytes.subarray(1, 3))])).toEqual([
			new Uint8Array([1, 2]),
		]);
	});

	it("encodes blobs larger than one fromCharCode chunk", () => {
		const bytes = new Uint8Array(100_000).map((_, index) => index % 251);
		expect(decodeDbParams([encodeDbParam(bytes)])).toEqual([bytes]);
	});

	it("binds arrays as JSON text for vector32(?)", () => {
		expect(decodeDbParams([[0.5, 1, -2]])).toEqual(["[0.5,1,-2]"]);
	});

	it("leaves other objects alone", () => {
		expect(decodeDbParams([{ __ploy_blob: "AA==", extra: true }])).toEqual([
			{ __ploy_blob: "AA==", extra: true },
		]);
		expect(decodeDbParams(undefined)).toBeUndefined();
	});

	it("returns blob columns as byte arrays, like D1", () => {
		const row = { id: 1, data: Buffer.from([1, 2]), raw: new ArrayBuffer(1) };
		expect(normalizeDbRows([row])).toEqual([{ id: 1, data: [1, 2], raw: [0] }]);
		const plain = { id: 2 };
		expect(normalizeDbRows([plain])[0]).toBe(plain);
	});

	it("ships the same encoder in the worker runtime code", async () => {
		const { encodeDbParam: runtimeEncode } = (await import(
			`data:text/javascript;charset=utf-8,${encodeURIComponent(
				`${DB_PARAMS_RUNTIME_CODE}\nexport { encodeDbParam };`,
			)}`
		)) as { encodeDbParam: typeof encodeDbParam };
		const embedding = new Float32Array([1, 2]);
		expect(runtimeEncode(embedding)).toEqual(encodeDbParam(embedding));
		expect(runtimeEncode("x")).toBe("x");
	});
});

describe("vector index validation", () => {
	it.each(["libsql_vector_idx", "vector_top_k"])(
		"rejects %s so production and local behave the same",
		(fn) => {
			expect(() => validateStatement(`SELECT ${fn}(x)`, [])).toThrow(
				`${fn}() is not supported`,
			);
		},
	);

	it("accepts exact vector search", () => {
		expect(() =>
			validateStatement(
				"SELECT id FROM chunks ORDER BY vector_distance_cos(embedding, vector32(?)) LIMIT 5",
				["[1,2]"],
			),
		).not.toThrow();
	});
});
