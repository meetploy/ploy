// Runs real handler processes with the entrypoint of the handler image. Storage,
// the deployment lookup and the project's database are stand-ins; that database
// records what the project's code really did, and on which handler.

import { type ChildProcess, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { freePort, wait } from "./broker-process.test-helpers.js";

import type { AddressInfo } from "node:net";

const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));

export interface Effect {
	/** The name of the handler that ran the code. */
	handler: string;
	statement: string;
}

export interface Handler {
	publicPort: number;
	preflightPort: number;
	kill: (signal: NodeJS.Signals) => void;
	isRunning: () => boolean;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** What the deployment lookup answers for the project under test. */
export interface Deployment {
	/** The source of the project's worker. */
	worker: string;
	resolved: object;
}

/** A name server that answers every question with `addresses`. */
export async function startNameServer() {
	const socket = createSocket("udp4");
	const nameServer = {
		addresses: [] as string[],
		/** Makes a Node process ask this server. */
		env: {} as Record<string, string>,
		close: () => socket.close(),
	};
	socket.on("message", (question, { address, port }) => {
		let end = 12;
		while (question[end]) {
			end += question[end] + 1;
		}
		const header = Buffer.from(question.subarray(0, 12));
		header.writeUInt16BE(0x8180, 2);
		header.writeUInt16BE(nameServer.addresses.length, 6);
		header.writeUInt32BE(0, 8);
		const answers = nameServer.addresses.map((ip) =>
			Buffer.from([
				...[0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4],
				...ip.split(".").map(Number),
			]),
		);
		socket.send(
			Buffer.concat([header, question.subarray(12, end + 5), ...answers]),
			port,
			address,
		);
	});
	socket.bind(0, "127.0.0.1");
	await once(socket, "listening");
	const servers = JSON.stringify([
		`127.0.0.1:${String(socket.address().port)}`,
	]);
	const useServer = `import dns from "node:dns"; dns.promises.setServers(${servers});`;
	nameServer.env = {
		NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(useServer)}`,
	};
	return nameServer;
}

export type NameServer = Awaited<ReturnType<typeof startNameServer>>;

export async function startHandlers(deployment: Deployment) {
	const effects: Effect[] = [];
	const internalPort = await freePort();
	const directory = mkdtempSync(join(tmpdir(), "ploy-handlers-"));
	const children = new Set<ChildProcess>();
	const platforms: Server[] = [];

	/** The services one handler calls, so that its statements carry its name. */
	async function startPlatform(handler: string): Promise<string> {
		const server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk) => (body += String(chunk)));
			request.on("end", () => {
				const url = request.url ?? "";
				const json = (value: object) => {
					response.setHeader("Content-Type", "application/json");
					response.end(JSON.stringify(value));
				};
				if (url.startsWith("/deployment-resolver/")) {
					json(deployment.resolved);
				} else if (url.startsWith("/runtime/")) {
					const { query } = JSON.parse(body) as { query: string };
					effects.push({ handler, statement: query });
					json({ results: [], success: true, meta: {} });
				} else if (url.endsWith("/index.js")) {
					response.end(deployment.worker);
				} else if (url.includes("list-type")) {
					response.end("<ListBucketResult></ListBucketResult>");
				} else {
					response.statusCode = 404;
					response.end();
				}
			});
		}).listen(0, "127.0.0.1");
		await once(server, "listening");
		platforms.push(server);
		return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
	}

	/** Starts a handler, but does not wait until it can answer. */
	async function launch(
		name: string,
		ip: string,
		brokerUrl: string,
	): Promise<Handler & { output: () => string }> {
		const platform = await startPlatform(name);
		const publicPort = await freePort();
		const workerd =
			process.env.WORKERD_BIN ??
			join(REPOSITORY, "apps/handler/node_modules/workerd/bin/workerd");
		const preflightPort = await freePort();
		// The image has one handler per container, so these ports are fixed.
		const withOwnPorts = join(directory, name);
		writeFileSync(
			withOwnPorts,
			`#!/bin/sh\nexec "${workerd}" "$@" --socket-addr "http=${ip}:${String(publicPort)}" --socket-addr "preflight=${ip}:${String(preflightPort)}"\n`,
		);
		chmodSync(withOwnPorts, 0o755);

		let output = "";
		const child = spawn(
			"sh",
			[join(REPOSITORY, "infra/handler-entrypoint.sh")],
			{
				cwd: join(REPOSITORY, "apps/handler"),
				env: {
					PATH: process.env.PATH,
					NODE_ENV: "production",
					WORKERD_BIN: withOwnPorts,
					HANDLER_INTERNAL_ADDR: `${ip}:${String(internalPort)}`,
					PRIMARY_HANDLER_URL: `http://${ip}:${String(internalPort)}`,
					BROKER_URL: brokerUrl,
					INTERNAL_URL: platform,
					S3_URL: platform,
					DB_URL: platform,
					SANDBOX_URL: platform,
					PLOY_DIAGNOSTICS_URL: platform,
					S3_BUCKET: "test",
					S3_ENDPOINT: platform,
					S3_REGION: "auto",
					S3_ACCESS_KEY_ID: "test",
					S3_SECRET_ACCESS_KEY: "test",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		children.add(child);
		child.stdout.on("data", (chunk) => (output += String(chunk)));
		child.stderr.on("data", (chunk) => (output += String(chunk)));
		const exited = once(child, "exit").then(([code, signal]) => {
			children.delete(child);
			return {
				code: code as number | null,
				signal: signal as NodeJS.Signals | null,
			};
		});
		return {
			publicPort,
			preflightPort,
			kill: (signal) => child.kill(signal),
			isRunning: () => children.has(child),
			exited,
			output: () => output,
		};
	}

	/** Starts a handler on an address of its own, such as 127.0.0.2. */
	async function start(
		name: string,
		ip: string,
		brokerUrl: string,
	): Promise<Handler> {
		const handler = await launch(name, ip, brokerUrl);
		for (;;) {
			const up = await fetch(`http://${ip}:${String(handler.publicPort)}/`, {
				headers: { Host: "localhost" },
			}).then(
				() => true,
				() => false,
			);
			if (up) {
				return handler;
			}
			if (!handler.isRunning()) {
				throw new Error(`Handler exited while starting: ${handler.output()}`);
			}
			await wait(50);
		}
	}

	return {
		effects,
		internalPort,
		launch,
		start,
		close() {
			for (const child of children) {
				child.kill("SIGKILL");
			}
			for (const platform of platforms) {
				platform.closeAllConnections();
				platform.close();
			}
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

export type Handlers = Awaited<ReturnType<typeof startHandlers>>;
