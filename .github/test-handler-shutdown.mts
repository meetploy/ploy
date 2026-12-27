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
/** The orders that were carried out, as "<handler> <body>". */
const orders: string[] = [];
const gate = createServer((request, response) => {
	response.setHeader("Connection", "close");
	if (request.url === "/order") {
		let order = "";
		request.on("data", (chunk) => (order += String(chunk)));
		request.on("end", () => {
			orders.push(order);
			response.end();
		});
		return;
	}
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
async function acceptsConnections(
	name: string,
	port: number,
): Promise<boolean> {
	return await docker(
		"exec",
		name,
		"bash",
		"-c",
		`exec 3<>/dev/tcp/127.0.0.1/${port}`,
	).then(
		() => true,
		() => false,
	);
}

/** Starts a request that runs until `releaseRequests`. */
async function hold(name: string, port: number) {
	const held = heldResponses.size;
	const request = { finished: false, answer: Promise.resolve("") };
	request.answer = get(`${await address(name, port)}/delay`)
		.then(async (response) => await response.text())
		.catch(String)
		.finally(() => (request.finished = true));
	await until(async () => heldResponses.size === held + 1, "a running request");
	return request;
}

async function checkBusyPort(label: string, port: number) {
	const name = `${network}-${label}`;
	await handler(name);
	const running = await hold(name, port);
	// A build preflight that runs as well must not keep the port open.
	const preflight = await hold(name, 8082);
	assert.equal(await acceptsConnections(name, port), true);

	await docker("kill", "--signal", "TERM", name);
	await until(
		async () => !(await acceptsConnections(name, port)),
		`refused connections on the ${label} port`,
	);
	assert.equal(
		await docker("inspect", "--format", "{{.State.Running}}", name),
		"true",
	);
	assert.equal(running.finished, false, "the running request must go on");

	releaseRequests();
	assert.equal(await running.answer, "DELAYED\n");
	assert.equal(await preflight.answer, "DELAYED\n");
	assert.equal(await docker("wait", name), "0");
	console.log(`PASS: a stopping handler refuses on its busy ${label} port`);
}

/**
 * A proxy that prefers the first of `handlers`, with the retry settings of the
 * hosted one. Its own policy, `spread`, is a private module: `first` stands in
 * for it, as both pick the same handler again while it counts as available.
 */
async function startProxy(label: string, handlers: string[]) {
	const name = `${network}-proxy-${label}`;
	const caddyfile = join(directory, `Caddyfile.${label}`);
	await writeFile(
		caddyfile,
		`{
	debug
}
:80 {
	reverse_proxy ${handlers.map((handler) => `${handler}:8080`).join(" ")} {
		lb_policy first
		lb_retries 2
		fail_duration 10s
		max_fails 2
	}
}`,
	);
	await start(
		name,
		"-p",
		"127.0.0.1::80",
		"-v",
		`${caddyfile}:/etc/caddy/Caddyfile:ro`,
		"caddy:2.11.7",
	);
	const url = await address(name, 80);
	const order = async (body: string) => {
		const startedAt = performance.now();
		const response = await fetch(`${url}/order`, {
			...(body ? { method: "POST", body } : {}),
			signal: AbortSignal.timeout(5_000),
		});
		return {
			status: response.status,
			handler: await response.text(),
			ms: performance.now() - startedAt,
		};
	};
	const refusals = async () =>
		(await docker("logs", name))
			.split("\n")
			.filter(
				(line) =>
					line.includes('"msg":"upstream roundtrip"') &&
					line.includes("connect: connection refused"),
			).length;
	await until(
		async () => (await get(url).catch(() => null))?.ok === true,
		"Caddy",
	);
	assert.equal((await order("before")).handler, "old");
	return { name, order, refusals };
}

/** The proxy still knows handlers that stop and are busy. */
async function checkProxyRetry() {
	const old = `${network}-retry-old`;
	const older = `${network}-retry-older`;
	const next = `${network}-retry-next`;
	await Promise.all([
		handler(old, ["-e", "HANDLER_NAME=old"]),
		handler(older, ["-e", "HANDLER_NAME=older"]),
		handler(next, ["-e", "HANDLER_NAME=next"]),
	]);
	// A proxy remembers refusals, so each request gets one that has seen none.
	const cases = await Promise.all(
		["", "a body", "x".repeat(200_000)].map(async (body, index) => ({
			body,
			proxy: await startProxy(`one-${index}`, [old, next]),
		})),
	);
	const twoRefuse = await startProxy("two", [old, older, next]);

	const running = await hold(cases[0].proxy.name, 80);
	const runningOlder = await hold(older, 8080);
	await docker("kill", "--signal", "TERM", old, older);
	await sleep(200);
	orders.length = 0;
	for (const { body, proxy } of cases) {
		const { handler: ranOn, ms } = await proxy.order(body);
		assert.equal(ranOn, "next");
		assert(ms < 1_000, `answered after ${ms} ms`);
		assert.equal(await proxy.refusals(), 2, "only the last try may succeed");
		console.log(`${body ? "POST" : "GET"} answered after ${ms.toFixed()} ms`);
	}
	assert.deepEqual(
		orders,
		cases.map(({ body }) => `next ${body}`),
	);
	console.log("PASS: Caddy sends new requests to the next handler at once");

	// A known limit: the retries are used up before the third handler's turn.
	orders.length = 0;
	assert.equal((await twoRefuse.order("a body")).status, 502);
	assert.equal(await twoRefuse.refusals(), 3);
	assert.deepEqual(orders, []);
	console.log("PASS: two refusing handlers use up the retries of Caddy");

	assert.equal(running.finished, false, "the running request must go on");
	assert.equal(runningOlder.finished, false, "the other one must go on too");
	releaseRequests();
	assert.equal(await running.answer, "DELAYED\n");
	assert.equal(await runningOlder.answer, "DELAYED\n");
	assert.equal(await docker("wait", old), "0");
	assert.equal(await docker("wait", older), "0");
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
    if (path === "/order") {
      const order = env.HANDLER_NAME + " " + await request.text();
      await env.GATE.fetch("http://gate/order", { method: "POST", body: order });
      return new Response(env.HANDLER_NAME);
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
    bindings = [
      (name = "GATE", service = "internal"),
      (name = "HANDLER_NAME", fromEnvironment = "HANDLER_NAME")
    ],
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
	await checkBusyPort("internal", 8081);
	await checkProxyRetry();
	await checkBusyPort("public", 8080);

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
