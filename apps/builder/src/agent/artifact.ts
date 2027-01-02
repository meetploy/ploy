import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { z } from "zod";

import { assertStaticDirectory } from "@/services/static-output.js";

import { isPrivateStaticPath } from "@meetploy/tools/build";

const entrySchema = z
	.object({
		path: z.string().min(1).max(4096),
		size: z.number().int().nonnegative(),
		type: z.enum(["file", "directory"]),
	})
	.strict();
export interface ArtifactLimits {
	maxBytes: number;
	maxFiles: number;
}
export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = {
	maxBytes: 2 * 1024 ** 3,
	maxFiles: 100_000,
};

export function artifactTransferLimit(limits: ArtifactLimits): number {
	const bytes = limits.maxBytes + limits.maxFiles * (8192 + 4) + 4;
	if (
		!Number.isSafeInteger(limits.maxBytes) ||
		limits.maxBytes <= 0 ||
		!Number.isSafeInteger(limits.maxFiles) ||
		limits.maxFiles <= 0 ||
		!Number.isSafeInteger(bytes)
	) {
		throw new Error("Invalid artifact transfer limit");
	}
	return bytes;
}

function safePath(path: string): void {
	if (
		isAbsolute(path) ||
		path.includes("\\") ||
		path.includes(":") ||
		path.includes("\0") ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	) {
		throw new Error("Invalid artifact path");
	}
}

// Length-prefixed JSON entries followed by exactly size bytes. Only files and
// directories exist in this format; no link or executable extraction semantics.
export async function packArtifact(
	target: string,
	roots: Record<string, string>,
	checkout: string,
	limits = DEFAULT_ARTIFACT_LIMITS,
	staticOutput = false,
): Promise<string[]> {
	const skipped: string[] = [];
	if (staticOutput) {
		await assertStaticDirectory(checkout, roots.output);
	}
	const root = await realpath(checkout);
	const out = await open(target, "w", 0o600);
	let count = 0;
	let total = 0;
	async function append(data: Uint8Array) {
		let offset = 0;
		while (offset < data.length) {
			offset += (await out.write(data, offset, data.length - offset))
				.bytesWritten;
		}
	}
	async function visit(source: string, path: string, parents: Set<string>) {
		safePath(path);
		const actual = await realpath(source);
		const rel = relative(root, actual);
		if (
			rel === ".." ||
			rel.startsWith("../") ||
			isAbsolute(rel) ||
			parents.has(actual)
		) {
			throw new Error("Artifact link escapes checkout or forms a cycle");
		}
		const stat = await lstat(actual);
		if (!stat.isFile() && !stat.isDirectory()) {
			throw new Error("Unsupported artifact file");
		}
		if (++count > limits.maxFiles) {
			throw new Error("Artifact file limit exceeded");
		}
		const size = stat.isFile() ? stat.size : 0;
		total += size;
		if (total > limits.maxBytes) {
			throw new Error("Artifact size limit exceeded");
		}
		const header = Buffer.from(
			JSON.stringify({
				path,
				size,
				type: stat.isFile() ? "file" : "directory",
			}),
		);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(header.length);
		await append(length);
		await append(header);
		if (stat.isFile()) {
			let written = 0;
			for await (const chunk of createReadStream(actual)) {
				const bytes = chunk as Buffer;
				written += bytes.length;
				if (written > size) {
					throw new Error("Artifact changed while packing");
				}
				await append(bytes);
			}
			if (written !== size) {
				throw new Error("Artifact changed while packing");
			}
		} else {
			const ancestors = new Set(parents).add(actual);
			const publicFiles =
				staticOutput && (path === "output" || path.startsWith("output/"));
			for (const child of await readdir(actual, { withFileTypes: true })) {
				// Check before realpath materializes a link as a publishable file.
				const publicPath = `${path}/${child.name}`.slice("output/".length);
				if (
					publicFiles &&
					(child.isSymbolicLink() || isPrivateStaticPath(publicPath))
				) {
					skipped.push(publicPath);
					continue;
				}
				await visit(
					join(actual, child.name),
					`${path}/${child.name}`,
					ancestors,
				);
			}
		}
	}
	try {
		for (const [path, source] of Object.entries(roots)) {
			await visit(source, path, new Set());
		}
		await append(Buffer.alloc(4));
	} finally {
		await out.close();
	}
	return skipped;
}

export async function unpackArtifact(
	stream: ReadableStream<Uint8Array>,
	destination: string,
	limits = DEFAULT_ARTIFACT_LIMITS,
): Promise<void> {
	const reader = stream.getReader();
	let buffer = Buffer.alloc(0);
	async function take(size: number): Promise<Buffer> {
		const parts: Buffer[] = [];
		let remaining = size;
		while (remaining) {
			if (!buffer.length) {
				const next = await reader.read();
				if (next.done) {
					throw new Error("Truncated artifact");
				}
				buffer = Buffer.from(next.value);
			}
			const length = Math.min(remaining, buffer.length);
			parts.push(buffer.subarray(0, length));
			buffer = buffer.subarray(length);
			remaining -= length;
		}
		return Buffer.concat(parts, size);
	}
	let total = 0;
	let count = 0;
	const seen = new Set<string>();
	await mkdir(destination, { recursive: true, mode: 0o700 });
	try {
		for (;;) {
			const length = (await take(4)).readUInt32BE();
			if (!length) {
				break;
			}
			if (length > 8192) {
				throw new Error("Artifact header too large");
			}
			const entry = entrySchema.parse(
				JSON.parse((await take(length)).toString()),
			);
			safePath(entry.path);
			if (seen.has(entry.path)) {
				throw new Error("Duplicate artifact entry");
			}
			seen.add(entry.path);
			if (
				++count > limits.maxFiles ||
				(total += entry.size) > limits.maxBytes
			) {
				throw new Error("Artifact limit exceeded");
			}
			const path = resolve(destination, entry.path);
			if (entry.type === "directory") {
				if (entry.size) {
					throw new Error("Invalid directory entry");
				}
				await mkdir(path, { recursive: true, mode: 0o700 });
				continue;
			}
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			const file = await open(path, "wx", 0o600);
			try {
				let remaining = entry.size;
				while (remaining) {
					const bytes = await take(Math.min(remaining, 65536));
					let offset = 0;
					while (offset < bytes.length) {
						offset += (await file.write(bytes, offset, bytes.length - offset))
							.bytesWritten;
					}
					remaining -= bytes.length;
				}
			} finally {
				await file.close();
			}
		}
		if (buffer.length || !(await reader.read()).done) {
			throw new Error("Trailing artifact data");
		}
	} finally {
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
