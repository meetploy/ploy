import { expect, test, vi } from "vitest";

import {
	boundArtifactStream,
	downloadChunkedArtifact,
} from "./boat-artifact.js";

const CHUNK = 32 * 1024 ** 2;
function fixture(size = CHUNK + 5) {
	let index = 0;
	const command = vi.fn(async (script: string, _signal?: AbortSignal) =>
		script.includes("stat -c") ? String(size) : "",
	);
	const download = vi.fn(async (_path: string, _signal: AbortSignal) => {
		const chunk = index++;
		return new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					Buffer.alloc(Math.min(CHUNK, size - chunk * CHUNK), chunk + 1),
				);
				controller.close();
			},
		});
	});
	const controller = new AbortController();
	return {
		path: "/home/user/result.pack",
		maxBytes: 3 * 1024 ** 3,
		signal: controller.signal,
		controller,
		command,
		download,
	};
}

test("streams ordered chunks and removes its staging directory", async () => {
	const options = fixture(CHUNK * 2 + 5);
	const stream = await downloadChunkedArtifact(options);
	const reader = stream.getReader();
	const seen: number[][] = [];
	for (;;) {
		const next = await reader.read();
		if (next.done) {
			break;
		}
		seen.push([next.value.length, next.value[0]]);
	}
	expect(seen).toEqual([
		[CHUNK, 1],
		[CHUNK, 2],
		[5, 3],
	]);
	expect(
		options.command.mock.calls.filter(([script]) => script.includes("dd if=")),
	).toEqual([
		[expect.stringContaining("skip=0 count=32"), expect.any(AbortSignal)],
		[expect.stringContaining("skip=32 count=32"), expect.any(AbortSignal)],
		[expect.stringContaining("skip=64 count=32"), expect.any(AbortSignal)],
	]);
	expect(options.command.mock.calls.at(-1)).toEqual([
		expect.stringMatching(/^rm -rf -- '\/tmp\/ploy-artifact-/),
	]);
});

test.each([0, CHUNK + 1])(
	"rejects incorrect chunk lengths and cleans up: %s",
	async (length) => {
		const options = fixture();
		options.download.mockImplementation(
			async () => new Response(Buffer.alloc(length)).body!,
		);
		await expect(
			new Response(await downloadChunkedArtifact(options)).arrayBuffer(),
		).rejects.toThrow(/artifact chunk/i);
		expect(options.download).toHaveBeenCalledTimes(1);
		expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
	},
);

test("cleans up after a later download fails without restarting the transfer", async () => {
	const options = fixture();
	options.download
		.mockResolvedValueOnce(new Response(Buffer.alloc(CHUNK)).body!)
		.mockRejectedValueOnce(new Error("provider failed"));
	await expect(
		new Response(await downloadChunkedArtifact(options)).arrayBuffer(),
	).rejects.toThrow("provider failed");
	expect(options.download).toHaveBeenCalledTimes(2);
	expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
});

test("cancels the active body and removes staging without downloading more", async () => {
	const options = fixture();
	const cancel = vi.fn();
	options.download.mockImplementation(
		async () =>
			new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from("partial"));
				},
				cancel,
			}),
	);
	const reader = (await downloadChunkedArtifact(options)).getReader();
	await reader.read();
	await reader.cancel();
	expect(cancel).toHaveBeenCalled();
	expect(options.download).toHaveBeenCalledTimes(1);
	expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
});

test("passes cancellation through staging and still cleans up", async () => {
	const options = fixture();
	options.command.mockImplementation(async (script, signal) => {
		if (script.startsWith("rm")) {
			return "";
		}
		return await new Promise<string>((_resolve, reject) => {
			signal!.addEventListener(
				"abort",
				() => reject(new Error("deployment cancelled")),
				{ once: true },
			);
			options.controller.abort(new Error("deployment cancelled"));
		});
	});
	await expect(downloadChunkedArtifact(options)).rejects.toThrow(
		"deployment cancelled",
	);
	expect(options.download).not.toHaveBeenCalled();
	expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
});

test("rejects oversized or malformed stat output before staging chunks", async () => {
	const options = fixture();
	options.command.mockResolvedValue("9007199254740992");
	await expect(downloadChunkedArtifact(options)).rejects.toThrow("size limit");
	expect(options.download).not.toHaveBeenCalled();
	expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
});

test("caller abort interrupts a pending body read and cleans staging", async () => {
	const options = fixture();
	let started!: () => void;
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	options.download.mockImplementation(
		async () =>
			new ReadableStream({
				start() {
					started();
				},
			}),
	);
	const stream = await downloadChunkedArtifact(options);
	const reading = new Response(stream).arrayBuffer();
	await ready;
	options.controller.abort(new Error("deployment cancelled"));
	await expect(reading).rejects.toThrow("deployment cancelled");
	expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
});

test("immediate cancellation removes staging", async () => {
	const options = fixture();
	await (await downloadChunkedArtifact(options)).cancel();
	expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/);
	expect(options.download.mock.calls.length).toBeLessThanOrEqual(1);
});

test("caller abort cleans staging while output is backpressured", async () => {
	const options = fixture();
	const stream = await downloadChunkedArtifact(options);
	await vi.waitFor(() => expect(options.download).toHaveBeenCalledTimes(1));
	options.controller.abort(new Error("deployment cancelled"));
	await vi.waitFor(() =>
		expect(options.command.mock.calls.at(-1)?.[0]).toMatch(/^rm -rf/),
	);
	await expect(stream.getReader().read()).rejects.toThrow(
		"deployment cancelled",
	);
});

test("bounds direct response bytes", async () => {
	const stream = new Response("oversized").body!;
	await expect(
		new Response(boundArtifactStream(stream, 2)).text(),
	).rejects.toThrow("size limit");
});
