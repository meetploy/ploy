import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer,
	get,
	type IncomingMessage,
	type Server,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { AddressInfo } from "node:net";

// Runs the handler's real configuration in a runtime that can drop workers.
// The internal API and the storage are stand-ins, so that a "deploy" is one
// assignment and every load of a worker can be counted.

const HANDLER_DIR = resolve(import.meta.dirname, "..");
const WORKERD =
	process.env.WORKERD_BIN ?? join(HANDLER_DIR, "node_modules/.bin/workerd");
const DROP_AFTER_MS = 1_500;

function canDropWorkers(): boolean {
	const directory = mkdtempSync(join(tmpdir(), "ploy-drop-probe-"));
	try {
		writeFileSync(
			join(directory, "probe.js"),
			`export default { test(_, env) { if (typeof env.loader.drop !== "function") throw new Error("no drop()"); } };`,
		);
		writeFileSync(
			join(directory, "probe.capnp"),
			`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "probe", worker = (
 modules = [(name = "probe.js", esModule = embed "probe.js")], compatibilityDate = "2025-09-15",
 bindings = [(name = "loader", workerLoader = ())]))]);`,
		);
		execFileSync(
			WORKERD,
			["test", "--experimental", join(directory, "probe.capnp")],
			{ stdio: "ignore", timeout: 10_000 },
		);
		return true;
	} catch {
		return false;
	} finally {
		rmSync(directory, { recursive: true });
	}
}

const WORKER = `
let copy;
const reports = [];
const ballast = new Uint8Array(BALLAST_MIB * 1048576).fill(1);
export default {
	async fetch(request, env, ctx) {
		copy ??= crypto.randomUUID();
		const { pathname, searchParams } = new URL(request.url);
		if (pathname === "/stream") {
			let chunks = 0;
			return new Response(new ReadableStream({
				async pull(controller) {
					if (chunks++ === 40) return controller.close();
					await scheduler.wait(100);
					controller.enqueue(new TextEncoder().encode("."));
				},
			}));
		}
		if (pathname === "/socket") {
			const [client, server] = Object.values(new WebSocketPair());
			server.accept();
			server.addEventListener("message", (event) => server.send(copy + event.data));
			server.addEventListener("close", () => server.close());
			return new Response(null, { status: 101, webSocket: client });
		}
		if (pathname === "/background") {
			ctx.waitUntil(
				scheduler.wait(4000).then(() => env.API.fetch("http://api/report?copy=" + copy)),
			);
		}
		if (pathname === "/report") reports.push(searchParams.get("copy"));
		// Without a use after startup, V8 could collect it from a live copy.
		if (pathname === "/ballast") return new Response(String(ballast.length));
		if (pathname === "/reports") return Response.json(reports);
		if (pathname === "/bound") return env.API.fetch("http://api/");
		return new Response(copy);
	},
};`;

interface TestDeployment {
	id: string;
	ballastMib?: number;
	/** Deployment that the binding API leads to. */
	api?: string;
}

describe.skipIf(!canDropWorkers())("old copies of an app (e2e)", () => {
	const hosts = new Map<string, TestDeployment>();
	const deployments = new Map<string, TestDeployment>();
	const loads = new Map<string, number>();
	const processes: ChildProcess[] = [];
	const servers: Server[] = [];
	let internalPort = 0;
	let storagePort = 0;

	function deploy(host: string, deployment: TestDeployment): void {
		deployments.set(deployment.id, deployment);
		hosts.set(host, deployment);
		hosts.set(`app--${deployment.id}.example.com`, deployment);
	}

	async function listen(
		answer: (url: URL) => string | undefined,
	): Promise<number> {
		const server = createServer((request, response) => {
			const body = answer(new URL(request.url ?? "/", "http://stand-in"));
			response.writeHead(body === undefined ? 404 : 200);
			response.end(body);
		});
		servers.push(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		return (server.address() as AddressInfo).port;
	}

	async function startHandler(dropAfterMs: number) {
		const ports = await Promise.all(
			["http", "internal", "preflight"].map(async (name) => {
				const server = createServer().listen(0, "127.0.0.1");
				await once(server, "listening");
				const { port } = server.address() as AddressInfo;
				server.close();
				await once(server, "close");
				return { name, port };
			}),
		);
		const child = spawn(
			WORKERD,
			[
				"serve",
				"--experimental",
				...ports.map(
					({ name, port }) => `--socket-addr=${name}=127.0.0.1:${port}`,
				),
				`--external-addr=internal=127.0.0.1:${internalPort}`,
				`--external-addr=s3=127.0.0.1:${storagePort}`,
				...["db", "primary", "broker", "sandbox", "diagnostics"].map(
					(name) => `--external-addr=${name}=127.0.0.1:1`,
				),
				join(HANDLER_DIR, "workerd.capnp"),
			],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					S3_BUCKET: "ploy",
					S3_ENDPOINT: "http://storage.test",
					S3_REGION: "us-east-1",
					S3_ACCESS_KEY_ID: "key",
					S3_SECRET_ACCESS_KEY: "secret",
					DEPLOYMENT_CACHE_TTL_MS: "100",
					REPLACED_WORKER_DROP_AFTER_MS: String(dropAfterMs),
				},
			},
		);
		processes.push(child);
		let output = "";
		for (const stream of [child.stdout, child.stderr]) {
			stream.on("data", (data: Buffer) => {
				output = (output + data.toString()).slice(-4_000);
			});
		}
		const { port } = ports[0];

		const open = (host: string, path = "/") =>
			new Promise<IncomingMessage>((accept, reject) => {
				get(
					{ host: "127.0.0.1", port, path, headers: { Host: host } },
					accept,
				).on("error", reject);
			});
		const read = async (host: string, path = "/") => {
			const response = await open(host, path);
			let body = "";
			for await (const chunk of response.setEncoding("utf8")) {
				body += chunk;
			}
			expect(response.statusCode, `${body}\n${output}`).toBe(200);
			return body;
		};
		for (let i = 0; ; i++) {
			try {
				await read("localhost");
				break;
			} catch (error) {
				if (i === 100) {
					throw error;
				}
				await sleep(50);
			}
		}
		return {
			port,
			open,
			read,
			rssMib: () =>
				Number(
					execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
						encoding: "utf8",
					}),
				) / 1024,
			/** Lets the cached host expire, then waits with other requests going on. */
			async wait(ms: number) {
				const end = Date.now() + ms;
				while (Date.now() < end) {
					await read("localhost");
					await sleep(100);
				}
			},
		};
	}

	const refresh = () => sleep(150);
	beforeAll(async () => {
		internalPort = await listen((url) => {
			const scoped = /^\/deployment-resolver\/runtime\/[^/]+\/([^/]+)$/.exec(
				url.pathname,
			)?.[1];
			const deployment = scoped
				? deployments.get(scoped)
				: hosts.get(url.searchParams.get("url") ?? "");
			return (
				deployment &&
				JSON.stringify({
					projectId: "project",
					deploymentId: deployment.id,
					immutable: url.searchParams.get("url")?.startsWith("app--"),
					projectKind: "dynamic",
					organizationId: "org",
					serviceBindings: deployment.api && [
						{
							bindingName: "API",
							targetProjectId: "project",
							targetDeploymentId: deployment.api,
							targetHost: "api.example.com",
						},
					],
				})
			);
		});
		storagePort = await listen((url) => {
			const [, id, file] =
				/^\/ploy\/sites\/project\/([^/]+)\/(.+)$/.exec(url.pathname) ?? [];
			const deployment = deployments.get(id);
			if (
				!deployment ||
				(file !== "index.js" && file !== "ploy-manifest.json")
			) {
				return undefined;
			}
			if (file === "ploy-manifest.json") {
				return JSON.stringify({ version: 1, mainModule: "index.js" });
			}
			loads.set(id, (loads.get(id) ?? 0) + 1);
			return WORKER.replace("BALLAST_MIB", String(deployment.ballastMib ?? 1));
		});
	});

	afterAll(async () => {
		for (const child of processes) {
			child.kill("SIGKILL");
		}
		for (const server of servers) {
			server.closeAllConnections();
			server.close();
		}
	});

	test.concurrent(
		"frees the old copy after a deploy, and its address loads it again",
		async () => {
			const handler = await startHandler(DROP_AFTER_MS);
			const host = "memory.example.com";
			deploy(host, { id: "memory0", ballastMib: 100 });
			await handler.read(host);
			// Each deploy replaces 100 MiB. Without dropping, five would add up.
			for (let i = 1; i <= 5; i++) {
				deploy(host, { id: `memory${i}`, ballastMib: 100 });
				await refresh();
				await handler.read(host);
			}
			const full = handler.rssMib();
			const newest = await handler.read(host);
			await handler.wait(DROP_AFTER_MS + 1_500);
			// The allocator may keep the memory of one for the next worker.
			expect(full - handler.rssMib()).toBeGreaterThan(300);
			expect(await handler.read(host)).toBe(newest);
			expect(loads.get("memory5")).toBe(1);

			await handler.read("app--memory0.example.com");
			expect(loads.get("memory0")).toBe(2);
		},
	);

	test.concurrent(
		"lets a stream and a WebSocket finish on the old copy",
		async () => {
			const handler = await startHandler(DROP_AFTER_MS);
			const host = "127.0.0.1";
			deploy(host, { id: "running1", ballastMib: 200 });
			const old = await handler.read(host);
			const stream = await handler.open(host, "/stream");
			const socket = new WebSocket(`ws://127.0.0.1:${handler.port}/socket`);
			await once(socket, "open");
			const echo = async (message: string) => {
				socket.send(message);
				const [event] = (await once(socket, "message")) as [
					MessageEvent<string>,
				];
				return event.data;
			};
			expect(await echo("-1")).toBe(`${old}-1`);

			deploy(host, { id: "running2" });
			await refresh();
			const current = await handler.read(host);
			expect(current).not.toBe(old);
			await handler.wait(DROP_AFTER_MS + 1_500);

			// Dropped: its own address gets a fresh copy. What was running goes on.
			expect(await handler.read("app--running1.example.com")).not.toBe(old);
			expect(loads.get("running1")).toBe(2);
			const during = handler.rssMib();
			expect(await echo("-2")).toBe(`${old}-2`);
			let chunks = "";
			for await (const chunk of stream.setEncoding("utf8")) {
				chunks += chunk;
			}
			expect(chunks).toHaveLength(40);
			expect(await echo("-3")).toBe(`${old}-3`);

			socket.close();
			await once(socket, "close");
			await handler.wait(DROP_AFTER_MS + 1_500);
			// Both copies are freed, so two workers of that size fit in their place.
			for (const id of ["running3", "running4"]) {
				deploy(`${id}.example.com`, { id, ballastMib: 200 });
				await handler.read(`${id}.example.com`);
			}
			expect(handler.rssMib()).toBeLessThan(during + 100);
		},
	);

	test.concurrent(
		"lets background work finish when nothing else uses the old copy",
		async () => {
			const handler = await startHandler(DROP_AFTER_MS);
			const host = "background.example.com";
			deploy("report.example.com", { id: "report" });
			deploy(host, { id: "background1", api: "report" });
			const old = await handler.read(host, "/background");
			deploy(host, { id: "background2", api: "report" });
			await refresh();
			await handler.read(host);
			await handler.wait(DROP_AFTER_MS + 1_000);
			expect(await handler.read("app--background1.example.com")).not.toBe(old);
			expect(await handler.read("report.example.com", "/reports")).toBe("[]");

			await handler.wait(2_500);
			expect(await handler.read("report.example.com", "/reports")).toBe(
				JSON.stringify([old]),
			);
		},
	);

	test.concurrent(
		"does not reload anything when a rollback follows soon",
		async () => {
			const handler = await startHandler(DROP_AFTER_MS);
			const host = "rollback.example.com";
			deploy(host, { id: "rollback1" });
			const first = await handler.read(host);
			deploy(host, { id: "rollback2" });
			await refresh();
			await handler.read(host);
			await handler.wait(DROP_AFTER_MS / 2);
			deploy(host, { id: "rollback1" });
			await refresh();
			expect(await handler.read(host)).toBe(first);
			await handler.wait(DROP_AFTER_MS + 1_500);
			expect(await handler.read(host)).toBe(first);
			expect(loads.get("rollback1")).toBe(1);
		},
	);

	test.concurrent(
		"replaces an app and the app it is bound to together",
		async () => {
			const handler = await startHandler(DROP_AFTER_MS);
			const host = "bound.example.com";
			deploy("api.example.com", { id: "api1" });
			deploy(host, { id: "bound1", api: "api1" });
			const firstApi = await handler.read(host, "/bound");
			const first = await handler.read(host);

			deploy("api.example.com", { id: "api2" });
			deploy(host, { id: "bound1", api: "api2" });
			await refresh();
			const secondApi = await handler.read(host, "/bound");
			expect(secondApi).not.toBe(firstApi);
			const second = await handler.read(host);
			expect(second).not.toBe(first);
			await handler.wait(DROP_AFTER_MS + 1_500);
			expect(await handler.read(host)).toBe(second);
			expect(await handler.read(host, "/bound")).toBe(secondApi);

			// Both old copies are gone: going back to the old target loads them again.
			deploy("api.example.com", { id: "api1" });
			deploy(host, { id: "bound1", api: "api1" });
			await refresh();
			expect(await handler.read(host, "/bound")).not.toBe(firstApi);
			expect(await handler.read(host)).not.toBe(first);
		},
	);

	test.concurrent("keeps old copies when it is switched off", async () => {
		const handler = await startHandler(0);
		const host = "off.example.com";
		deploy(host, { id: "off1" });
		const first = await handler.read(host);
		deploy(host, { id: "off2" });
		await refresh();
		await handler.read(host);
		await handler.wait(DROP_AFTER_MS + 1_500);
		expect(await handler.read("app--off1.example.com")).toBe(first);
	});
});
