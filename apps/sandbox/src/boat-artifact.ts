import { randomUUID } from "node:crypto";

import { shellQuote } from "@meetploy/sandbox-core";

const CHUNK_BYTES = 32 * 1024 ** 2;
export const DEFAULT_TRANSFER_BYTES = 3 * 1024 ** 3;

export function boundArtifactStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
): ReadableStream<Uint8Array> {
	let received = 0;
	return stream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				received += chunk.length;
				if (received > maxBytes) {
					throw new Error("Artifact transfer size limit exceeded");
				}
				controller.enqueue(chunk);
			},
		}),
	);
}

export async function downloadChunkedArtifact({
	path,
	maxBytes,
	signal,
	command,
	download,
}: {
	path: string;
	maxBytes: number;
	signal: AbortSignal;
	command: (script: string, signal?: AbortSignal) => Promise<string>;
	download: (
		path: string,
		signal: AbortSignal,
	) => Promise<ReadableStream<Uint8Array>>;
}): Promise<ReadableStream<Uint8Array>> {
	const directory = `/tmp/ploy-artifact-${randomUUID()}`;
	const part = `${directory}/part`;
	const abort = new AbortController();
	const transferSignal = AbortSignal.any([signal, abort.signal]);
	let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	const state: { iterator?: AsyncGenerator<Uint8Array, void, unknown> } = {};
	let output: ReadableStreamDefaultController<Uint8Array> | undefined;
	let cancelled = false;
	const cancelBody = () => {
		void activeReader?.cancel(transferSignal.reason).catch(() => undefined);
		if (state.iterator) {
			cancelled = true;
			void state.iterator
				.return()
				.then(cleanup, cleanup)
				.then(
					() => output?.error(transferSignal.reason),
					(error: unknown) => output?.error(error),
				);
		}
	};
	transferSignal.addEventListener("abort", cancelBody, { once: true });
	let cleanupPromise: Promise<void> | undefined;
	const cleanup = () =>
		(cleanupPromise ??= command(`rm -rf -- ${shellQuote(directory)}`)
			.then(() => undefined)
			.finally(() => transferSignal.removeEventListener("abort", cancelBody)));
	let size: number;
	try {
		transferSignal.throwIfAborted();
		const output = await command(
			`source=$(realpath -- ${shellQuote(path)}) && case "$source" in /home/user/*|/tmp/*) ;; *) exit 1 ;; esac && test -f "$source" && umask 077 && mkdir -- ${shellQuote(directory)} && stat -c %s -- "$source"`,
			transferSignal,
		);
		size = Number(output.trim());
		if (
			!/^\d+$/.test(output.trim()) ||
			!Number.isSafeInteger(size) ||
			size < 0 ||
			size > maxBytes
		) {
			throw new Error("Artifact transfer size limit exceeded");
		}
		transferSignal.throwIfAborted();
	} catch (error) {
		await cleanup();
		throw error;
	}

	async function* chunks() {
		try {
			for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
				transferSignal.throwIfAborted();
				const expected = Math.min(CHUNK_BYTES, size - offset);
				await command(
					`source=$(realpath -- ${shellQuote(path)}) && case "$source" in /home/user/*|/tmp/*) ;; *) exit 1 ;; esac && test -f "$source" && dd if="$source" of=${shellQuote(part)} bs=1048576 skip=${String(offset / 1024 ** 2)} count=32 status=none`,
					transferSignal,
				);
				transferSignal.throwIfAborted();
				const reader = (await download(part, transferSignal)).getReader();
				activeReader = reader;
				let received = 0;
				try {
					for (;;) {
						transferSignal.throwIfAborted();
						const next = await reader.read();
						transferSignal.throwIfAborted();
						if (next.done) {
							break;
						}
						received += next.value.length;
						if (received > expected) {
							throw new Error("Artifact chunk exceeds expected size");
						}
						yield next.value;
					}
					if (received !== expected) {
						throw new Error("Truncated artifact chunk");
					}
				} finally {
					await reader.cancel().catch(() => undefined);
					reader.releaseLock();
					activeReader = undefined;
				}
			}
		} finally {
			await cleanup();
		}
	}

	const iterator = chunks();
	state.iterator = iterator;
	return new ReadableStream<Uint8Array>({
		start(controller) {
			output = controller;
		},
		async pull(controller) {
			try {
				const next = await iterator.next();
				if (!cancelled) {
					if (next.done) {
						controller.close();
					} else {
						controller.enqueue(next.value);
					}
				}
			} catch (error) {
				if (!cancelled) {
					controller.error(error);
				}
			}
		},
		async cancel(reason) {
			cancelled = true;
			abort.abort(reason);
			try {
				await iterator.return();
			} finally {
				await cleanup();
			}
		},
	});
}
