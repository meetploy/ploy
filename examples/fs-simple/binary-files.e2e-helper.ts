import { expect, test } from "vitest";

interface SignedUrl {
	url: string;
	method: "GET" | "PUT";
	headers: Record<string, string>;
}

/** A PNG header followed by every byte value, so any text decoding shows. */
const PNG = new Uint8Array([
	137,
	80,
	78,
	71,
	13,
	10,
	26,
	10,
	...Array.from({ length: 256 }, (_, index) => index),
]);

/**
 * Binary, streaming and signed-URL cases shared by the emulator and the
 * deployed (builder → handler) runs, so both paths behave the same.
 */
export function defineBinaryFileTests(baseUrl: () => string): void {
	const sign = async (body: Record<string, unknown>): Promise<SignedUrl> => {
		const response = await fetch(`${baseUrl()}/sign`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.status).toBe(200);
		return await response.json();
	};

	test("round-trips a binary file byte for byte", async () => {
		const put = await fetch(`${baseUrl()}/files/images/logo.png`, {
			method: "PUT",
			headers: { "Content-Type": "image/png" },
			body: PNG,
		});
		expect(put.status).toBe(200);
		expect(await put.json()).toMatchObject({
			key: "images/logo.png",
			size: PNG.byteLength,
		});

		const get = await fetch(`${baseUrl()}/files/images/logo.png`);
		expect(get.status).toBe(200);
		expect(get.headers.get("Content-Type")).toBe("image/png");
		expect(new Uint8Array(await get.arrayBuffer())).toEqual(PNG);

		const head = await fetch(`${baseUrl()}/files/images/logo.png`, {
			method: "HEAD",
		});
		expect(head.headers.get("X-File-Size")).toBe(String(PNG.byteLength));
	}, 30000);

	test("reads a byte range", async () => {
		const response = await fetch(`${baseUrl()}/files/images/logo.png`, {
			headers: { Range: "bytes=1-3" },
		});
		expect(response.status).toBe(206);
		expect(await response.text()).toBe("PNG");
	}, 30000);

	test("pages through a listing with a cursor", async () => {
		for (const key of ["paged/a", "paged/b", "paged/c"]) {
			await fetch(`${baseUrl()}/files/${key}`, { method: "PUT", body: key });
		}
		const first = await (
			await fetch(`${baseUrl()}/list?prefix=paged/&limit=2`)
		).json();
		expect(first.objects.map((object) => object.key)).toEqual([
			"paged/a",
			"paged/b",
		]);
		expect(first.truncated).toBe(true);

		const second = await (
			await fetch(
				`${baseUrl()}/list?prefix=paged/&limit=2&cursor=${encodeURIComponent(first.cursor)}`,
			)
		).json();
		expect(second.objects.map((object) => object.key)).toEqual(["paged/c"]);
		expect(second.truncated).toBe(false);
	}, 30000);

	test("downloads through a signed GET URL", async () => {
		const signed = await sign({ key: "images/logo.png" });
		const response = await fetch(signed.url);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Content-Disposition")).toContain(
			'attachment; filename="logo.png"',
		);
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);

		const tampered = new URL(signed.url);
		tampered.pathname = tampered.pathname.replace("logo.png", "other.png");
		expect((await fetch(tampered)).status).toBe(403);
	}, 30000);

	test("uploads directly through a signed PUT URL", async () => {
		const key = `uploads/${crypto.randomUUID()}.png`;
		const signed = await sign({
			key,
			method: "PUT",
			contentType: "image/png",
			maxSize: 1024,
		});

		const tooLarge = await fetch(signed.url, {
			method: "PUT",
			headers: signed.headers,
			body: new Uint8Array(2048),
		});
		expect(tooLarge.status).toBe(413);

		const wrongType = await fetch(signed.url, {
			method: "PUT",
			headers: { "Content-Type": "text/html" },
			body: "<script>alert(1)</script>",
		});
		expect(wrongType.status).toBe(415);

		const upload = await fetch(signed.url, {
			method: "PUT",
			headers: signed.headers,
			body: PNG,
		});
		expect(upload.status).toBe(200);

		const stored = await fetch(`${baseUrl()}/files/${key}`);
		expect(new Uint8Array(await stored.arrayBuffer())).toEqual(PNG);

		const replay = await fetch(signed.url, {
			method: "PUT",
			headers: signed.headers,
			body: PNG,
		});
		expect(replay.status).toBe(412);
	}, 30000);
}
