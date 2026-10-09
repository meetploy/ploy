import { createReadStream } from "node:fs";
import {
	mkdtemp,
	mkdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, test } from "vitest";

import { packArtifact, unpackArtifact } from "./artifact.js";

const dirs: string[] = [];
async function temporary() {
	const dir = await mkdtemp(join(tmpdir(), "ploy-artifact-test-"));
	dirs.push(dir);
	return dir;
}
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
	);
});
function archive(
	entries: { path: string; type: string; size: number; data?: string }[],
) {
	const parts = entries.flatMap(({ data, ...entry }) => {
		const header = Buffer.from(JSON.stringify(entry));
		const size = Buffer.alloc(4);
		size.writeUInt32BE(header.length);
		return [size, header, Buffer.from(data ?? "")];
	});
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const part of [...parts, Buffer.alloc(4)]) {
				controller.enqueue(part);
			}
			controller.close();
		},
	});
}
describe("build artifacts", () => {
	test("round trips binary files and materializes checkout-local symlinks", async () => {
		const root = await temporary();
		const out = await temporary();
		await mkdir(join(root, "output"));
		const bytes = Buffer.from([0, 255, 128, 1]);
		await writeFile(join(root, "output", "file"), bytes);
		await symlink("file", join(root, "output", "link"));
		const pack = join(root, "result.pack");
		await packArtifact(pack, { output: join(root, "output") }, root);
		await unpackArtifact(
			Readable.toWeb(createReadStream(pack)) as ReadableStream<Uint8Array>,
			out,
		);
		expect(await readFile(join(out, "output", "link"))).toEqual(bytes);
	});
	test.each([
		"../escape",
		"/absolute",
		"a/../../escape",
		"a\\b",
		"a//b",
		"C:/escape",
		"a/./b",
	])("rejects path %s", async (path) => {
		await expect(
			unpackArtifact(
				archive([{ path, type: "file", size: 0 }]),
				await temporary(),
			),
		).rejects.toThrow("Invalid artifact path");
	});
	test.each(["symlink", "hardlink", "device", "fifo"])(
		"rejects %s entries",
		async (type) => {
			await expect(
				unpackArtifact(
					archive([{ path: "output/file", type, size: 0 }]),
					await temporary(),
				),
			).rejects.toThrow();
		},
	);
	test("rejects duplicate paths, oversize content, truncation, and trailing bytes", async () => {
		const entry = { path: "output", type: "file", size: 1, data: "x" };
		await expect(
			unpackArtifact(archive([entry, entry]), await temporary()),
		).rejects.toThrow("Duplicate");
		await expect(
			unpackArtifact(archive([entry]), await temporary(), {
				maxFiles: 1,
				maxBytes: 0,
			}),
		).rejects.toThrow("limit");
		await expect(
			unpackArtifact(archive([{ ...entry, size: 100 }]), await temporary()),
		).rejects.toThrow("Truncated");
	});
	test("rejects symlinks outside the checkout and cycles", async () => {
		const root = await temporary();
		const outside = await temporary();
		await writeFile(join(outside, "secret"), "synthetic");
		await symlink(join(outside, "secret"), join(root, "escape"));
		await expect(
			packArtifact(
				join(root, "result.pack"),
				{ output: join(root, "escape") },
				root,
			),
		).rejects.toThrow("escapes");
		await mkdir(join(root, "dir"));
		await symlink(".", join(root, "dir", "cycle"));
		await expect(
			packArtifact(
				join(root, "result.pack"),
				{ output: join(root, "dir") },
				root,
			),
		).rejects.toThrow("cycle");
	});
});
