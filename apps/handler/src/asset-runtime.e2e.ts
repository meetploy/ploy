import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";

import { build } from "esbuild";
import { expect, test } from "vitest";

function read(
	origin: string,
	headers: Record<string, string> = {},
	method = "GET",
) {
	return new Promise<{
		status: number | undefined;
		headers: IncomingHttpHeaders;
		body: Buffer;
	}>((accept, reject) => {
		const req = request(
			`${origin}/asset.txt`,
			{ headers, method },
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () =>
					accept({
						status: response.statusCode,
						headers: response.headers,
						body: Buffer.concat(chunks),
					}),
				);
			},
		);
		req.on("error", reject);
		req.setTimeout(2000, () =>
			req.destroy(new Error("Asset request timed out")),
		);
		req.end();
	});
}

async function assertAssetRuntime() {
	const directory = await mkdtemp(join(tmpdir(), "ploy-asset-runtime-"));
	const root = resolve(import.meta.dirname, "../../..");
	const content = Buffer.from("asset runtime regression\n".repeat(100));
	const compressed = gzipSync(content);
	let indexReads = 0;
	let objectReads = 0;
	let child: ChildProcess | undefined;
	let logs = "";
	const storage = createServer((req, res) => {
		if (req.url === "/deployment/ploy-assets.json") {
			indexReads++;
			res.end(JSON.stringify({ version: 1, paths: ["/asset.txt"] }));
		} else if (req.url === "/deployment/assets/asset.txt") {
			objectReads++;
			res.writeHead(200, {
				"Content-Encoding": "gzip",
				"Content-Type": "text/plain",
			});
			res.end(compressed);
		} else {
			res.writeHead(404);
			res.end();
		}
	});
	const socket = createServer();
	try {
		storage.listen(0, "127.0.0.1");
		socket.listen(0, "127.0.0.1");
		await Promise.all([once(storage, "listening"), once(socket, "listening")]);
		const storageAddress = storage.address();
		const address = socket.address();
		if (
			!storageAddress ||
			typeof storageAddress === "string" ||
			!address ||
			typeof address === "string"
		) {
			throw new Error("No test port");
		}
		await new Promise<void>((done, reject) =>
			socket.close((error) => (error ? reject(error) : done())),
		);
		const bundle = await build({
			stdin: {
				contents: `import { tryServeDynamicAsset } from ${JSON.stringify(join(import.meta.dirname, "serve.ts"))};
export default { async fetch(request, env) {
 const client = {
  getObject: async (key) => { const r = await env.storage.fetch('http://storage/' + key); return r.status === 404 ? null : r.text(); },
  getObjectResponse: async (key) => { const r = await env.storage.fetch('http://storage/' + key); return r.status === 404 ? null : r; }
 };
 return await tryServeDynamicAsset(client, 'deployment/', new URL(request.url).pathname, request, { version: 1, assets: { index: 'ploy-assets.json' } }) ?? new Response('Not found', {status:404});
} };`,
				resolveDir: root,
				sourcefile: "asset-runtime.ts",
			},
			bundle: true,
			format: "esm",
			platform: "node",
			external: ["node:*", "cloudflare:*"],
			write: false,
			tsconfig: join(root, "apps/handler/tsconfig.json"),
		});
		await writeFile(
			join(directory, "worker.mjs"),
			bundle.outputFiles[0].contents,
		);
		await writeFile(
			join(directory, "test.capnp"),
			`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 services = [
  (name = "main", worker = (compatibilityDate = "2026-10-12", compatibilityFlags = ["nodejs_compat"], modules = [(name = "main", esModule = embed "worker.mjs")], bindings = [(name = "storage", service = "storage")])),
  (name = "storage", external = (address = "127.0.0.1:${String(storageAddress.port)}", http = ()))
 ],
 sockets = [(name = "http", address = "127.0.0.1:${String(address.port)}", http = (), service = "main")]
);`,
		);
		child = spawn(
			join(root, "apps/handler/node_modules/.bin/workerd"),
			["serve", join(directory, "test.capnp")],
			{ stdio: ["ignore", "pipe", "pipe"], detached: true },
		);
		child.stdout!.on("data", (data: Buffer) => {
			logs += data.toString();
		});
		child.stderr!.on("data", (data: Buffer) => {
			logs += data.toString();
		});
		const origin = `http://127.0.0.1:${String(address.port)}`;
		let ready = false;
		for (let attempt = 0; attempt < 100; attempt++) {
			if (child.exitCode !== null) {
				throw new Error(logs);
			}
			try {
				await read(origin, {}, "HEAD");
				ready = true;
				break;
			} catch {
				await new Promise((done) => setTimeout(done, 100));
			}
		}
		if (!ready) {
			throw new Error(`Worker did not start: ${logs}`);
		}
		const identity = await read(origin, { "Accept-Encoding": "identity" });
		expect(identity.status).toBe(200);
		expect(identity.headers["content-encoding"]).toBeUndefined();
		expect(identity.body).toEqual(content);
		const gzip = await read(origin, { "Accept-Encoding": "gzip" });
		expect(gzip.headers["content-encoding"]).toBe("gzip");
		expect(gunzipSync(gzip.body)).toEqual(content);
		expect(gzip.headers.etag).toBe(identity.headers.etag);
		expect(gzip.headers.vary).toBe("Accept-Encoding");
		const beforeConditional = objectReads;
		for (const method of ["GET", "HEAD"]) {
			const conditional = await read(
				origin,
				{ "If-None-Match": identity.headers.etag!, "Accept-Encoding": "gzip" },
				method,
			);
			expect(conditional.status).toBe(304);
			expect(conditional.body.length).toBe(0);
			expect(conditional.headers.etag).toBe(identity.headers.etag);
			expect(conditional.headers["cache-control"]).toBe(
				identity.headers["cache-control"],
			);
			expect(conditional.headers.vary).toBe("Accept-Encoding");
			expect(conditional.headers["content-length"]).toBeUndefined();
		}
		expect(objectReads).toBe(beforeConditional);
		expect(indexReads).toBe(1);
		const head = await read(origin, { "Accept-Encoding": "gzip" }, "HEAD");
		expect(head.status).toBe(200);
		expect(head.body.length).toBe(0);
		expect(head.headers.etag).toBe(identity.headers.etag);
		expect(head.headers["content-encoding"]).toBe(
			gzip.headers["content-encoding"],
		);
		expect(head.headers["content-type"]).toBe(gzip.headers["content-type"]);
		expect(head.headers["cache-control"]).toBe(gzip.headers["cache-control"]);
	} finally {
		if (child && child.exitCode === null) {
			const exited = once(child, "exit");
			process.kill(-child.pid!, "SIGTERM");
			await exited;
		}
		await new Promise<void>((done) => storage.close(() => done()));
		if (socket.listening) {
			await new Promise<void>((done) => socket.close(() => done()));
		}
		await rm(directory, { recursive: true, force: true });
	}
}

test(
	"serves representation-correct gzip/identity and bodyless conditional responses in workerd",
	assertAssetRuntime,
	60000,
);
