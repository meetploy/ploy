import { gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vitest";

vi.mock("@meetploy/db", () => ({ db: {}, sql: vi.fn(), tables: {} }));

const { AI_REQUEST_BODY_LIMIT, readAIObject } = await import(
	"./ai-delegation.js"
);

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
	return new Request("https://ploy.test/ai", { method: "POST", body, headers });
}

async function message(response: Response): Promise<string> {
	return ((await response.json()) as { message: string }).message;
}

describe("readAIObject", () => {
	it("matches LLM Gateway's 100 MiB request body limit", () => {
		expect(AI_REQUEST_BODY_LIMIT).toBe(100 * 1024 * 1024);
	});

	it("accepts a body of exactly the limit and rejects one byte more", async () => {
		const exact = `{"a":"${"x".repeat(32 - 8)}"}`;
		expect(exact).toHaveLength(32);
		expect(await readAIObject(post(exact), 32)).toEqual({
			a: "x".repeat(24),
		});
		const over = await readAIObject(post(`${exact} `), 32);
		expect(over).toBeInstanceOf(Response);
		expect((over as Response).status).toBe(413);
		expect(await message(over as Response)).toBe(
			"AI request body exceeds 32 bytes",
		);
	});

	it("caps the decompressed size too", async () => {
		const bomb = gzipSync(Buffer.from(`{"a":"${"x".repeat(4096)}"}`));
		expect(bomb.byteLength).toBeLessThan(1024);
		const result = await readAIObject(
			post(new Uint8Array(bomb), { "content-encoding": "gzip" }),
			1024,
		);
		expect((result as Response).status).toBe(413);
	});

	it("decodes stacked encodings in reverse order", async () => {
		const twice = gzipSync(gzipSync(Buffer.from('{"a":1}')));
		expect(
			await readAIObject(
				post(new Uint8Array(twice), { "content-encoding": "gzip, gzip" }),
			),
		).toEqual({ a: 1 });
	});

	it("treats identity as uncompressed", async () => {
		expect(
			await readAIObject(post('{"a":1}', { "content-encoding": "identity" })),
		).toEqual({ a: 1 });
	});

	it.each([
		["corrupt gzip", "not gzip", { "content-encoding": "gzip" }, 400],
		["unsupported encoding", "{}", { "content-encoding": "compress" }, 415],
		["invalid UTF-8", new Uint8Array([0x7b, 0xff, 0x7d]), {}, 400],
		["an array", "[]", {}, 400],
		["a non-JSON body", "not json", {}, 400],
	])("rejects %s", async (_name, body, headers, status) => {
		const result = await readAIObject(post(body as BodyInit, headers));
		expect((result as Response).status).toBe(status);
	});
});
