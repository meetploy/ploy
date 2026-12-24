import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import {
	createServer,
	request,
	type IncomingHttpHeaders,
	type Server,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** Runs the image proxy in the real runtime against a source of its own. */
const image = Buffer.alloc(100_000, 7);
image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const svg = Buffer.from(`<svg>${"<path d='M1 2 3'/>".repeat(5000)}</svg>`);
const cutOffAt = 10_000;

const LONG_CACHE = "public, max-age=31536000, immutable, no-transform";
const SHORT_CACHE = "public, max-age=60";

let directory: string;
let source: Server;
let runtime: ChildProcess;
let origin: string;
let openResponses = 0;

/** Sends without an end, as fast as the reader takes it. */
function sendForever(response: ServerResponse): void {
	while (!response.destroyed && response.write(image)) {
		// Fill the buffer.
	}
	response.once("drain", () => sendForever(response));
}

const sources: Record<string, (response: ServerResponse) => void> = {
	"/complete": (response) => {
		response.writeHead(200, { "Content-Length": image.length });
		response.end(image);
	},
	"/unknown-length": (response) => {
		response.write(image.subarray(0, cutOffAt));
		response.end(image.subarray(cutOffAt));
	},
	"/compressed": (response) => {
		const body = gzipSync(image);
		response.writeHead(200, {
			"Content-Encoding": "gzip",
			"Content-Length": body.length,
		});
		response.end(body);
	},
	"/cut-off": (response) => {
		response.writeHead(200, { "Content-Length": image.length });
		response.write(image.subarray(0, cutOffAt), () => response.destroy());
	},
	"/svg": (response) => {
		response.writeHead(200, { "Content-Length": svg.length });
		response.end(svg);
	},
	"/svg-unknown-length": (response) => {
		response.write(svg.subarray(0, cutOffAt));
		response.end(svg.subarray(cutOffAt));
	},
	"/svg-cut-off": (response) => {
		response.writeHead(200, { "Content-Length": svg.length });
		response.write(svg.subarray(0, cutOffAt), () => response.destroy());
	},
	"/large": (response) => {
		response.writeHead(200, { "Content-Length": 50_000_000_000 });
		sendForever(response);
	},
	"/endless": sendForever,
};

interface Answer {
	status: number | undefined;
	headers: IncomingHttpHeaders;
	body: Buffer;
	/** Whether the response ended the way HTTP ends a whole one. */
	complete: boolean;
}

function read(
	path: string,
	{ method = "GET", leaveAfter = Infinity } = {},
): Promise<Answer> {
	return new Promise((accept, reject) => {
		const headers = { "Accept-Encoding": "gzip" };
		const call = request(
			`${origin}${path}`,
			{ method, headers },
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					chunks.push(chunk);
					size += chunk.length;
					if (size >= leaveAfter) {
						response.destroy();
					}
				});
				response.on("error", () => undefined);
				response.on("close", () =>
					accept({
						status: response.statusCode,
						headers: response.headers,
						body: Buffer.concat(chunks),
						complete: response.complete,
					}),
				);
			},
		);
		call.on("error", reject);
		call.end();
	});
}

function listen(server: Server): Promise<number> {
	return new Promise((accept) => {
		server.listen(0, "127.0.0.1", () =>
			accept((server.address() as { port: number }).port),
		);
	});
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "ploy-image-runtime-"));
	source = createServer((call, response) => {
		openResponses++;
		response.on("close", () => openResponses--);
		sources[call.url ?? ""]?.(response);
	});
	const sourcePort = await listen(source);
	const socket = createServer();
	const port = await listen(socket);
	await new Promise((done) => socket.close(done));
	origin = `http://127.0.0.1:${port}`;

	const root = resolve(import.meta.dirname, "../../..");
	const bundle = await build({
		stdin: {
			contents: `import { handleImageProxy } from ${JSON.stringify(join(import.meta.dirname, "image-proxy.ts"))};
import { compressHandlerResponse } from ${JSON.stringify(join(import.meta.dirname, "serve.ts"))};
export default { async fetch(request, env) {
	if (new URL(request.url).pathname === "/ready") return new Response("ready");
	return compressHandlerResponse(request, await handleImageProxy({ imageUrl: "http://127.0.0.1:${sourcePort}" + new URL(request.url).pathname, method: request.method, fsDir: "deployment/", env }));
} };`,
			resolveDir: root,
			sourcefile: "image-proxy-runtime.ts",
		},
		bundle: true,
		format: "esm",
		platform: "node",
		external: ["node:*", "cloudflare:*"],
		write: false,
		tsconfig: join(root, "apps/handler/tsconfig.json"),
	});
	await writeFile(join(directory, "worker.mjs"), bundle.outputFiles[0].text);
	await writeFile(
		join(directory, "test.capnp"),
		`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [
		(name = "main", worker = (compatibilityDate = "2026-10-12", compatibilityFlags = ["nodejs_compat"], modules = [(name = "main", esModule = embed "worker.mjs")], bindings = [(name = "internet", service = "internet")])),
		(name = "internet", network = (allow = ["private", "public"]))
	],
	sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")]
);`,
	);
	runtime = spawn(
		join(root, "apps/handler/node_modules/.bin/workerd"),
		["serve", join(directory, "test.capnp")],
		{ stdio: "ignore", detached: true },
	);
	await vi.waitFor(
		async () => expect((await read("/ready")).status).toBe(200),
		{ timeout: 15_000, interval: 100 },
	);
});

afterAll(async () => {
	if (runtime.exitCode === null) {
		const exited = once(runtime, "exit");
		process.kill(-runtime.pid!, "SIGTERM");
		await exited;
	}
	source.closeAllConnections();
	await new Promise((done) => source.close(done));
	await rm(directory, { recursive: true, force: true });
});

describe("external images in the runtime", () => {
	it("passes on a complete image with its length", async () => {
		const answer = await read("/complete");

		expect(answer).toMatchObject({ status: 200, complete: true });
		expect(answer.headers["content-type"]).toBe("image/png");
		expect(answer.headers["content-length"]).toBe(String(image.length));
		expect(answer.headers["cache-control"]).toBe(LONG_CACHE);
		expect(answer.body.equals(image)).toBe(true);
	});

	it.each(["/unknown-length", "/compressed"])(
		"caches only briefly when the length is not known: %s",
		async (path) => {
			const answer = await read(path);

			expect(answer).toMatchObject({ status: 200, complete: true });
			expect(answer.headers["cache-control"]).toBe(SHORT_CACHE);
			expect(answer.body.equals(image)).toBe(true);
		},
	);

	it.each(["/cut-off", "/svg-cut-off"])(
		"does not end the response as complete when the source stops early: %s",
		async (path) => {
			const answer = await read(path);

			expect(answer.complete).toBe(false);
			expect(answer.body.length).toBeLessThan(image.length);
		},
	);

	it("compresses an SVG only when it is cached briefly", async () => {
		const known = await read("/svg");
		expect(known).toMatchObject({ status: 200, complete: true });
		expect(known.headers["cache-control"]).toBe(LONG_CACHE);
		expect(known.headers["content-encoding"]).toBeUndefined();
		expect(known.body.equals(svg)).toBe(true);

		const unknown = await read("/svg-unknown-length");
		expect(unknown).toMatchObject({ status: 200, complete: true });
		expect(unknown.headers["cache-control"]).toBe(SHORT_CACHE);
		expect(unknown.headers["content-encoding"]).toBe("gzip");
		expect(gunzipSync(unknown.body).equals(svg)).toBe(true);
	});

	it("answers HEAD with the headers of GET", async () => {
		for (const path of ["/complete", "/svg", "/unknown-length"]) {
			const get = await read(path);
			const head = await read(path, { method: "HEAD" });

			expect(head.body.length).toBe(0);
			for (const name of ["content-type", "content-length", "cache-control"]) {
				expect(head.headers[name]).toBe(get.headers[name]);
			}
		}
	});

	it("answers HEAD without keeping the source open", async () => {
		for (const path of ["/large", "/endless"]) {
			const answer = await read(path, { method: "HEAD" });

			expect(answer).toMatchObject({ status: 200, complete: true });
			expect(answer.headers["content-type"]).toBe("image/png");
			expect(answer.body.length).toBe(0);
		}
		await vi.waitFor(() => expect(openResponses).toBe(0), { timeout: 5000 });
	});

	it("closes the source when the client leaves", async () => {
		for (const path of ["/large", "/endless"]) {
			await read(path, { leaveAfter: 200_000 });
		}
		await vi.waitFor(() => expect(openResponses).toBe(0), { timeout: 5000 });
	});
});
