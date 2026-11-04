import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const requestId = "10000000-0000-4000-8000-000000000001";

async function unusedPort(): Promise<number> {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Expected a TCP listener");
	}
	await new Promise<void>((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
	return address.port;
}

describe("native trace response headers", () => {
	let directory: string;
	let process: ChildProcess | undefined;
	let origin: string;
	let output = "";

	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), "ploy-trace-headers-"));
		const port = await unusedPort();
		origin = `http://127.0.0.1:${String(port)}`;
		await build({
			stdin: {
				contents: `
import { compressResponse, withTraceHeaders } from "./serve.js";
import { withRequestAttribution } from "@meetploy/shared";
export default {
	fetch(request) {
		let response;
		if (request.headers.get("Upgrade") === "websocket") {
			const [client, server] = Object.values(new WebSocketPair());
			server.accept();
			server.addEventListener("message", (event) => server.send(event.data));
			server.addEventListener("close", () => server.close());
			response = new Response(null, { status: 101, webSocket: client });
		} else {
			response = new Response("ok", { headers: { "Content-Type": "text/plain" } });
		}
		return withRequestAttribution(
			compressResponse(request, withTraceHeaders(response, "project", "deployment")),
			${JSON.stringify(requestId)},
			{ response_source: "application", failure_domain: "none", error_code: "none", attribution: "confirmed" },
		);
	},
};`,
				resolveDir: import.meta.dirname,
			},
			outfile: join(directory, "worker.mjs"),
			bundle: true,
			format: "esm",
			platform: "node",
			external: ["node:*"],
			tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
		});
		await writeFile(
			join(directory, "workerd.capnp"),
			`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	services = [(name = "app", worker = (
		modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
		compatibilityDate = "2026-03-17",
		compatibilityFlags = ["nodejs_compat"],
	))],
	sockets = [(name = "http", address = "127.0.0.1:${String(port)}", http = (), service = "app")],
);`,
		);
		process = spawn(
			fileURLToPath(new URL("../node_modules/.bin/workerd", import.meta.url)),
			["serve", "workerd.capnp"],
			{ cwd: directory, stdio: ["ignore", "pipe", "pipe"] },
		);
		process.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		process.stderr?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		await vi.waitFor(
			async () => {
				if (process?.exitCode !== null) {
					throw new Error(`workerd exited: ${output}`);
				}
				const response = await fetch(origin);
				expect(response.status).toBe(200);
			},
			{ timeout: 15000, interval: 50 },
		);
	});

	afterAll(async () => {
		if (process && process.exitCode === null) {
			const exited = once(process, "exit");
			process.kill("SIGTERM");
			await exited;
		}
		if (directory) {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("preserves ordinary response bodies and attribution headers", async () => {
		const response = await fetch(origin);
		expect(await response.text()).toBe("ok");
		expect(response.headers.get("x-ploy-project-id")).toBe("project");
		expect(response.headers.get("x-ploy-deployment-id")).toBe("deployment");
		expect(response.headers.get("X-Request-Id")).toBe(requestId);
		expect(response.headers.get("X-Ploy-Response-Source")).toBe("application");
	});

	it("preserves a native upgrade and echoes after compression and attribution", async () => {
		const socket = new WebSocket(origin.replace("http:", "ws:"));
		try {
			await new Promise<void>((resolve, reject) => {
				socket.addEventListener("open", () => resolve(), { once: true });
				socket.addEventListener(
					"error",
					() => reject(new Error(`WebSocket upgrade failed: ${output}`)),
					{ once: true },
				);
			});
			const echoed = new Promise<string>((resolve) => {
				socket.addEventListener(
					"message",
					(event) => resolve(String(event.data)),
					{
						once: true,
					},
				);
			});
			socket.send("trace-upgrade-echo");
			expect(await echoed).toBe("trace-upgrade-echo");
		} finally {
			socket.close();
		}
	});
});
