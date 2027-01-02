import { createReadStream } from "node:fs";
import {
	mkdtemp,
	mkdir,
	readFile,
	rm,
	symlink,
	writeFile,
	readdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, test } from "vitest";

import {
	artifactTransferLimit,
	DEFAULT_ARTIFACT_LIMITS,
	packArtifact,
	unpackArtifact,
} from "./artifact.js";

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
	test("transfer bounds include maximum metadata and configurable expanded bytes", () => {
		expect(artifactTransferLimit(DEFAULT_ARTIFACT_LIMITS)).toBe(
			2 * 1024 ** 3 + 100_000 * 8196 + 4,
		);
		expect(
			artifactTransferLimit({ maxBytes: 4 * 1024 ** 3, maxFiles: 1 }),
		).toBe(4 * 1024 ** 3 + 8200);
		expect(() =>
			artifactTransferLimit({ maxBytes: Number.MAX_SAFE_INTEGER, maxFiles: 1 }),
		).toThrow("Invalid artifact transfer limit");
	});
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

test("static artifacts exclude private entries and links before materializing them", async () => {
	const root = await temporary();
	const output = join(root, "dist");
	const dest = await temporary();
	await mkdir(join(output, "node_modules"), { recursive: true });
	await mkdir(join(output, ".git"));
	await mkdir(join(output, ".well-known"));
	await writeFile(join(output, "index.html"), "home");
	await writeFile(join(output, ".env.local"), "private");
	await symlink(".env.local", join(output, "alias"));
	await symlink(root, join(output, "cycle"));
	await symlink("missing", join(output, "dangling"));
	const pack = join(root, "result.pack");
	const skipped = await packArtifact(
		pack,
		{ output },
		root,
		DEFAULT_ARTIFACT_LIMITS,
		true,
	);
	expect(skipped.sort()).toEqual([
		".env.local",
		".git",
		"alias",
		"cycle",
		"dangling",
		"node_modules",
	]);
	await unpackArtifact(
		Readable.toWeb(createReadStream(pack)) as ReadableStream<Uint8Array>,
		dest,
	);
	expect((await readdir(join(dest, "output"))).sort()).toEqual([
		".well-known",
		"index.html",
	]);
});
