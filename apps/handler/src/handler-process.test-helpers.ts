import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { build } from "esbuild";

const APP_DIRECTORY = resolve(import.meta.dirname, "..");
/** Refuses every connection. */
const UNUSED = "127.0.0.1:1";

/** Host and port of the services around the handler. */
export interface HandlerAddresses {
	internal: string;
	s3: string;
	internet: string;
	db?: string;
	primary?: string;
	broker?: string;
	sandbox?: string;
	diagnostics?: string;
}

export async function freePorts(count: number): Promise<number[]> {
	const servers = Array.from({ length: count }, () =>
		createServer().listen(0, "127.0.0.1"),
	);
	await Promise.all(servers.map((server) => once(server, "listening")));
	const ports = servers.map(
		(server) => (server.address() as { port: number }).port,
	);
	await Promise.all(
		servers.map((server) => new Promise((done) => server.close(done))),
	);
	return ports;
}

/**
 * Builds the handler from its sources and runs it with its own configuration
 * in the real runtime. The internet is replaced by a server of the test.
 */
export async function startHandler(options: {
	addresses: HandlerAddresses;
	env: Record<string, string>;
	/** For a service that has to know the port before the handler runs. */
	internalPort?: number;
}) {
	const directory = await mkdtemp(join(tmpdir(), "ploy-handler-"));
	const [port, freePort] = await freePorts(2);
	const internalPort = options.internalPort ?? freePort;

	let config = await readFile(join(APP_DIRECTORY, "workerd.capnp"), "utf8");
	const modules = Array.from(
		config.matchAll(/embed "dist\/([\w-]+)\.bundle\.js"/g),
		([, name]) => name,
	);
	await build({
		entryPoints: Object.fromEntries(
			modules.map((name) => [name, join(import.meta.dirname, `${name}.ts`)]),
		),
		bundle: true,
		format: "esm",
		platform: "node",
		external: ["node:*"],
		outdir: directory,
		tsconfig: join(APP_DIRECTORY, "tsconfig.json"),
	});
	config = config.replaceAll(
		/embed "dist\/([\w-]+)\.bundle\.js"/g,
		'embed "$1.js"',
	);
	const internet = /network = \([^]*?tlsOptions = \([^)]*\)\s*\)/;
	if (!internet.test(config)) {
		throw new Error("The internet service of workerd.capnp has changed");
	}
	await writeFile(
		join(directory, "workerd.capnp"),
		config.replace(internet, "external = (http = ())"),
	);

	const addresses: Required<HandlerAddresses> = {
		db: UNUSED,
		primary: `127.0.0.1:${internalPort}`,
		broker: UNUSED,
		sandbox: UNUSED,
		diagnostics: UNUSED,
		...options.addresses,
	};
	const child = spawn(
		"sh",
		[
			// As in the handler's image.
			resolve(APP_DIRECTORY, "../../infra/handler-output.sh"),
			// CI sets the build that the image ships.
			process.env.WORKERD_BIN ??
				join(APP_DIRECTORY, "node_modules/.bin/workerd"),
			"serve",
			"--experimental",
			"--socket-addr",
			`http=127.0.0.1:${port}`,
			"--socket-addr",
			`internal=127.0.0.1:${internalPort}`,
			"--socket-addr",
			"preflight=127.0.0.1:0",
			...Object.entries(addresses).flatMap(([name, address]) => [
				"--external-addr",
				`${name}=${address}`,
			]),
			"workerd.capnp",
		],
		{
			cwd: directory,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { PATH: process.env.PATH, ...options.env },
		},
	);
	let output = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
	}
	return {
		port,
		internalPort,
		output: () => output,
		exited: () => child.exitCode !== null,
		async stop() {
			if (child.pid !== undefined && child.exitCode === null) {
				const exited = once(child, "exit");
				process.kill(-child.pid, "SIGTERM");
				await exited;
			}
			await rm(directory, { recursive: true, force: true });
		},
	};
}

export type HandlerProcess = Awaited<ReturnType<typeof startHandler>>;
