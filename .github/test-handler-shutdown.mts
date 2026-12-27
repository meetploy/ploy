import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, get as httpGet, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const image = process.argv[2];
assert(image, "Usage: pnpm exec tsx .github/test-handler-shutdown.mts <image>");
const directory = await mkdtemp(join(tmpdir(), "ploy-handler-shutdown-"));
const network = `ploy-handler-shutdown-${process.pid}-${Date.now()}`;
const containers = new Set<string>();
const heldResponses = new Set<ServerResponse>();
const gate = createServer((_request, response) => {
	response.setHeader("Connection", "close");
	heldResponses.add(response);
	response.on("close", () => heldResponses.delete(response));
});
let gatePort = 0;

function releaseRequests() {
	for (const response of heldResponses) response.end("released");
	heldResponses.clear();
}

async function docker(...args: string[]): Promise<string> {
	const result = await exec("docker", args, { timeout: 90_000 });
	return (
		args[0] === "logs" ? result.stdout + result.stderr : result.stdout
	).trim();
}

async function until(check: () => Promise<boolean>, label: string) {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (await check()) return;
		await sleep(100);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

async function get(url: string): Promise<Response> {
	return await fetch(url, { signal: AbortSignal.timeout(90_000) });
}

async function acceptingRequests(url: string): Promise<boolean> {
	return await new Promise((resolve) => {
		const request = httpGet(url, { agent: false, timeout: 500 }, (response) => {
			response.resume();
			resolve(true);
		});
		request.on("timeout", () => request.destroy());
		request.on("error", () => resolve(false));
	});
}

async function start(name: string, ...args: string[]) {
	containers.add(name);
	await docker("run", "-d", "--name", name, "--network", network, ...args);
}

async function address(name: string, port: number): Promise<string> {
	return `http://${await docker("port", name, `${port}/tcp`)}`;
}

async function handler(name: string, env: string[] = []) {
	await start(
		name,
		"-p",
		"127.0.0.1::8080",
		"-p",
		"127.0.0.1::8081",
		"-p",
		"127.0.0.1::8082",
		"-v",
		`${join(directory, "workerd.capnp")}:/app/workerd.capnp:ro`,
		"-e",
		`INTERNAL_URL=http://host.docker.internal:${gatePort}`,
		...(process.platform === "linux"
			? ["--add-host", "host.docker.internal:host-gateway"]
			: []),
		...env,
		image,
	);
	const url = await address(name, 8080);
	try {
		await until(
			async () => (await get(url).catch(() => null))?.ok === true,
			name,
		);
	} catch (error) {
		console.error(await docker("logs", name));
		throw error;
	}
	const executable = await docker(
		"exec",
		name,
		"sh",
		"-c",
		'read child < /proc/1/task/1/children; readlink "/proc/$child/exe"',
	);
	assert.equal(
		executable,
		"/usr/local/bin/workerd",
		"tini must supervise Ploy's workerd build directly",
	);
	return url;
}

async function checkDrain(throughProxy: boolean) {
	const name = `${network}-${throughProxy ? "proxy-backend" : "direct"}`;
	const handlerUrl = await handler(name);
	let url = handlerUrl;
	const standby = `${network}-standby`;
	const proxy = `${network}-proxy`;
	if (throughProxy) {
		await handler(standby);
		await writeFile(
			join(directory, "Caddyfile"),
			`:80 {
			reverse_proxy ${name}:8080 ${standby}:8080 {
				lb_policy first
				fail_duration 1s
				lb_try_duration 2s
			}
		}`,
		);
		await start(
			proxy,
			"-p",
			"127.0.0.1::80",
			"-v",
			`${join(directory, "Caddyfile")}:/etc/caddy/Caddyfile:ro`,
			"caddy:2.11.4",
		);
		url = await address(proxy, 80);
		await until(
			async () => (await get(url).catch(() => null))?.ok === true,
			"Caddy",
		);
	}

	const stream = await get(`${url}/stream`);
	assert.equal(stream.status, 200);
	assert(stream.body);
	const reader = stream.body.getReader();
	const first = await reader.read();
	assert.equal(new TextDecoder().decode(first.value), "FIRST\n");
	const remainder = (async () => {
		let result = "";
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return result;
			result += new TextDecoder().decode(chunk.value);
		}
	})();
	const delayed = get(`${url}/delay`).then(async (response) => {
		assert.equal(response.status, 200);
		if (!throughProxy) {
			assert.equal(
				response.headers.get("connection"),
				"close",
				"delayed response must observe runtime drain",
			);
		}
		return await response.text();
	});
	// Attach rejection handlers before shutdown so a regression reports assertions.
	let responsesFinished = false;
	const responses = Promise.allSettled([remainder, delayed]).then((results) => {
		responsesFinished = true;
		return results;
	});
	await until(
		async () => (await (await get(handlerUrl)).text()) === "2",
		"both requests in flight",
	);
	await until(
		async () => heldResponses.size === 2,
		"both requests blocked on the test gate",
	);
	if (throughProxy) {
		await writeFile(
			join(directory, "Caddyfile"),
			`:80 {
 reverse_proxy ${standby}:8080
}`,
		);
		await docker(
			"exec",
			proxy,
			"caddy",
			"reload",
			"--config",
			"/etc/caddy/Caddyfile",
		);
	}
	await docker("kill", "--signal", "TERM", name);
	await until(
		async () => !(await acceptingRequests(handlerUrl)),
		"runtime stopping HTTP acceptance",
	);
	assert.equal(
		responsesFinished,
		false,
		"requests must remain pending after SIGTERM",
	);
	assert.equal(
		await docker("inspect", "--format", "{{.State.Running}}", name),
		"true",
	);
	if (throughProxy) {
		assert.equal(
			await (await get(url)).text(),
			"0",
			"new requests must reach the standby",
		);
	}
	releaseRequests();
	const results = await responses;
	assert.deepEqual(results, [
		{ status: "fulfilled", value: "LAST\n" },
		{ status: "fulfilled", value: "DELAYED\n" },
	]);
	assert.equal(await docker("wait", name), "0");
	assert.equal(
		await docker("inspect", "--format", "{{.State.ExitCode}}", name),
		"0",
	);
	console.log(
		`PASS: ${throughProxy ? "Caddy replacement" : "direct shutdown"} preserves streams and delayed headers`,
	);
}

/** Asked inside the container: a published port accepts for it. */
async function acceptsInternalCalls(name: string): Promise<boolean> {
	return await docker(
		"exec",
		name,
		"bash",
		"-c",
		"exec 3<>/dev/tcp/127.0.0.1/8081",
	).then(
		() => true,
		() => false,
	);
}

async function checkInternalPort() {
	const name = `${network}-internal`;
	await handler(name);
	let finished = false;
	const running = get(`${await address(name, 8081)}/delay`)
		.then(async (response) => await response.text())
		.catch(String)
		.finally(() => (finished = true));
	// A build preflight that runs as well must not keep the internal port open.
	const preflight = get(`${await address(name, 8082)}/delay`)
		.then(async (response) => await response.text())
		.catch(String);
	await until(async () => heldResponses.size === 2, "two running calls");
	assert.equal(await acceptsInternalCalls(name), true);

	await docker("kill", "--signal", "TERM", name);
	await until(
		async () => !(await acceptsInternalCalls(name)),
		"refused internal calls",
	);
	assert.equal(
		await docker("inspect", "--format", "{{.State.Running}}", name),
		"true",
	);
	assert.equal(finished, false, "the running internal call must go on");

	releaseRequests();
	assert.equal(await running, "DELAYED\n");
	assert.equal(await preflight, "DELAYED\n");
	assert.equal(await docker("wait", name), "0");
	console.log("PASS: a stopping handler refuses new internal calls");
}

try {
	await new Promise<void>((resolve, reject) => {
		gate.once("error", reject);
		gate.listen(0, "0.0.0.0", resolve);
	});
	const gateAddress = gate.address();
	assert(gateAddress && typeof gateAddress === "object");
	gatePort = gateAddress.port;
	const worker = `let active = 0;
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/delay") {
      active++;
      await (await env.GATE.fetch("http://gate/hold")).text();
      active--;
      return new Response("DELAYED\\n");
    }
    if (path === "/stream") {
      active++;
      return new Response(new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode("FIRST\\n"));
          env.GATE.fetch("http://gate/hold").then(response => response.text()).then(() => {
            controller.enqueue(encoder.encode("LAST\\n"));
            controller.close();
            active--;
          });
        }
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return new Response(String(active));
  }
};`;
	const services = [
		"internal",
		"s3",
		"db",
		"primary",
		"broker",
		"sandbox",
		"diagnostics",
	]
		.map((name) => `(name = "${name}", external = (http = ()))`)
		.join(",\n");
	await writeFile(
		join(directory, "workerd.capnp"),
		`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    compatibilityDate = "2025-09-15",
    bindings = [(name = "GATE", service = "internal")],
    modules = [(name = "worker", esModule = ${JSON.stringify(worker)})]
  )), ${services}],
  sockets = [
    (name = "http", address = "*:8080", http = (), service = "main"),
    (name = "internal", address = "*:8081", http = (), service = "main"),
    (name = "preflight", address = "*:8082", http = (), service = "main"),
    (name = "stop", address = "127.0.0.1:0", http = (), service = "main")
  ]
);`,
	);
	await docker(
		"network",
		"create",
		network,
		...(process.env.HANDLER_TEST_SUBNET
			? ["--subnet", process.env.HANDLER_TEST_SUBNET]
			: []),
	);
	await checkDrain(false);
	await checkDrain(true);
	await checkInternalPort();

	const fallback = `${network}-fallback`;
	await handler(fallback, ["-e", "SANDBOX_URL=http://unresolved.invalid:4006"]);
	assert.match(await docker("logs", fallback), /sandbox=127\.0\.0\.1:4006/);
	await docker("stop", "--time", "5", fallback);
	assert.equal(
		await docker("inspect", "--format", "{{.State.ExitCode}}", fallback),
		"0",
	);
	console.log("PASS: optional sandbox DNS fallback and idle shutdown");

	const invalid = `${network}-invalid`;
	await start(
		invalid,
		"-e",
		"INTERNAL_URL=http://unresolved.invalid:4003",
		image,
	);
	assert.notEqual(await docker("wait", invalid), "0");
	console.log("PASS: required DNS failure rejects startup");
} finally {
	releaseRequests();
	gate.closeAllConnections();
	await new Promise<void>((resolve) => gate.close(() => resolve()));
	await Promise.allSettled(
		[...containers].map(async (name) => await docker("rm", "-f", name)),
	);
	await docker("network", "rm", network).catch(() => undefined);
	await rm(directory, { recursive: true, force: true });
}
