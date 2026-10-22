import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Local native-runtime streaming/emission benchmark; production-like rollout
// comparisons must also include actual application, cache, and network traffic.
const root = resolve(import.meta.dirname, "..");
const directory = await mkdtemp(join(tmpdir(), "ploy-diagnostic-load-"));
let accepted = 0;
let unavailable = false;
const collector = createServer(async (request, response) => {
	for await (const _chunk of request) {
		/* Drain the synthetic event. */
	}
	accepted++;
	if (unavailable) await delay(200);
	response.writeHead(unavailable ? 503 : 204).end();
});
await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
const collectorAddress = collector.address();
if (!collectorAddress || typeof collectorAddress === "string")
	throw new Error("No collector port");
async function port(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (!address || typeof address === "string")
		throw new Error("No fixture port");
	return address.port;
}
const offPort = await port();
const onPort = await port();
execFileSync(
	resolve(root, "apps/handler/node_modules/.bin/esbuild"),
	[
		"apps/handler/src/diagnostics.ts",
		"--bundle",
		"--platform=browser",
		"--format=esm",
		`--outfile=${directory}/diagnostics.txt`,
	],
	{ cwd: root, stdio: ["ignore", "ignore", "inherit"] },
);
const diagnosticCode = await readFile(
	join(directory, "diagnostics.txt"),
	"utf8",
);
const code = `import {sendDiagnostic} from "diagnostics";
export default { fetch(request, env, ctx) {
 ctx.waitUntil(sendDiagnostic(env, {version:1, eventId:crypto.randomUUID(), requestId:request.headers.get("X-Request-Id"), kind:"scope", service:"handler", phase:"invoke", code:"none", timestamp:new Date().toISOString(), responseSource:"application", streamState:"unknown"}));
 const {readable,writable} = new TransformStream();
 ctx.waitUntil((async () => {const writer=writable.getWriter(); await writer.write(new TextEncoder().encode("first")); await new Promise(resolve => setTimeout(resolve,40)); await writer.write(new TextEncoder().encode("last")); await writer.close();})());
 return new Response(readable);
} };`;
const worker = (enabled: boolean) =>
	`(compatibilityDate="2025-09-15", modules=[(name="main",esModule=${JSON.stringify(code)}),(name="diagnostics",esModule=${JSON.stringify(diagnosticCode)})],bindings=[(name="diagnostics",service="collector"),(name="PLOY_DIAGNOSTICS_ENABLED",text="${enabled}")])`;
await writeFile(
	join(directory, "fixture.capnp"),
	`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services=[(name="off",worker=${worker(false)}),(name="on",worker=${worker(true)}),(name="collector",external=(address="127.0.0.1:${collectorAddress.port}",http=()))],sockets=[(name="off",address="127.0.0.1:${offPort}",http=(),service="off"),(name="on",address="127.0.0.1:${onPort}",http=(),service="on")]);`,
);
const runtime = spawn(
	resolve(root, "apps/handler/node_modules/.bin/workerd"),
	["serve", join(directory, "fixture.capnp")],
	{ cwd: root, detached: true, stdio: "ignore" },
);
async function sample(port: number): Promise<{ first: number; total: number }> {
	const started = performance.now();
	const response = await fetch(`http://127.0.0.1:${port}/`, {
		headers: { "X-Request-Id": randomUUID() },
	});
	const reader = response.body!.getReader();
	const first = await reader.read();
	const firstMs = performance.now() - started;
	if (new TextDecoder().decode(first.value) !== "first")
		throw new Error("Response buffered or first chunk lost");
	let remaining = "";
	for (;;) {
		const chunk = await reader.read();
		if (chunk.done) break;
		remaining += new TextDecoder().decode(chunk.value);
	}
	if (remaining !== "last") throw new Error("Response stream lost data");
	return { first: firstMs, total: performance.now() - started };
}
function p95(values: number[]): number {
	return values.sort((a, b) => a - b)[Math.floor(values.length * 0.95)];
}
try {
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			await sample(offPort);
			break;
		} catch {
			if (attempt === 99) throw new Error("Runtime did not start");
			await delay(100);
		}
	}
	for (let i = 0; i < 20; i++) {
		await sample(onPort);
		await sample(offPort);
	}
	const results = [];
	for (let round = 0; round < 3; round++) {
		const offSamples: Awaited<ReturnType<typeof sample>>[] = [];
		const onSamples: Awaited<ReturnType<typeof sample>>[] = [];
		for (let batch = 0; batch < 60; batch++) {
			const modes = batch % 2 ? [onPort, offPort] : [offPort, onPort];
			await Promise.all(
				modes.flatMap((current) =>
					Array.from({ length: 5 }, async () => {
						const result = await sample(current);
						(current === onPort ? onSamples : offSamples).push(result);
					}),
				),
			);
		}
		for (const [current, samples] of [
			[offPort, offSamples],
			[onPort, onSamples],
		] as const) {
			results.push({
				round,
				enabled: current === onPort,
				requests: samples.length,
				p95FirstByteMs: p95(samples.map((s) => s.first)),
				p95CompleteMs: p95(samples.map((s) => s.total)),
			});
		}
	}
	unavailable = true;
	const outage = await sample(onPort);
	if (outage.total > 150)
		throw new Error("Collector outage blocked the response");
	await delay(250);
	if (accepted !== 921)
		throw new Error(`Expected 921 diagnostic deliveries, got ${accepted}`);
	console.log(
		JSON.stringify(
			{
				runtime: "pinned workerd",
				workload:
					"10 concurrent (5 per mode, interleaved), 40ms streamed response, 300 requests per mode per round",
				results,
				collectorOutage: outage,
				accepted,
			},
			null,
			2,
		),
	);
} finally {
	if (runtime.pid) process.kill(-runtime.pid, "SIGKILL");
	collector.closeAllConnections();
	await new Promise<void>((resolve) => collector.close(() => resolve()));
	await rm(directory, { recursive: true, force: true });
}
