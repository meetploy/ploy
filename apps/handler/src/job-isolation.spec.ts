import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// Set WORKERD_TEST_DOCKER_BINARY to the pinned Linux binary on macOS to test
// the exact image runtime rather than npm's upstream (unenforced CPU limits).
const dockerBinary = process.env.WORKERD_TEST_DOCKER_BINARY;
const nativeBinary =
	process.env.WORKERD_BIN ||
	resolve(import.meta.dirname, "../node_modules/.bin/workerd");

async function freePort(): Promise<number> {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("No test port");
	}
	await new Promise<void>((done) => server.close(() => done()));
	return address.port;
}

interface Runtime {
	process: ChildProcess;
	publicUrl: string;
	internalPort: number;
	started: Promise<void>;
	stop: () => Promise<void>;
}

async function startRuntime(
	dir: string,
	isolated: boolean,
	jobsPort: number,
): Promise<Runtime> {
	const publicPort = await freePort();
	const internalPort = await freePort();
	const id = `ploy-job-isolation-${publicPort}`;
	const config = `${id}.capnp`;
	const jobsAddress = `${dockerBinary ? "host.docker.internal" : "127.0.0.1"}:${jobsPort}`;
	await writeFile(
		join(dir, config),
		`using W = import "/workerd/workerd.capnp";
const config :W.Config = (
 services = [
  (name = "cpu", worker = (compatibilityDate = "2025-09-15", modules = [(name = "cpu.js", esModule = embed "cpu.mjs")])),
  (name = "core", worker = (compatibilityDate = "2025-09-15", modules = [(name = "core.js", esModule = embed "core.mjs")], bindings = [(name = "cpu", service = "cpu")])),
  (name = "jobs", external = (address = "${jobsAddress}", http = ())),
  (name = "private", worker = (compatibilityDate = "2025-09-15", modules = [(name = "private.js", esModule = embed "private.mjs")], bindings = [(name = "core", service = "core"), (name = "jobs", service = "jobs"), (name = "HANDLER_JOB_ISOLATION", fromEnvironment = "HANDLER_JOB_ISOLATION")])),
  (name = "public", worker = (compatibilityDate = "2025-09-15", modules = [(name = "public.js", esModule = embed "public.mjs")], bindings = [(name = "core", service = "core")]))
 ],
 sockets = [
  (name = "http", address = "*:8080", http = (), service = "public"),
  (name = "internal", address = "*:8081", http = (), service = "private")
 ]
);`,
	);
	const command = dockerBinary ? "docker" : nativeBinary;
	const args = dockerBinary
		? [
				"run",
				"--rm",
				"--name",
				id,
				"-p",
				`127.0.0.1:${publicPort}:8080`,
				"-p",
				`127.0.0.1:${internalPort}:8081`,
				"-e",
				`HANDLER_JOB_ISOLATION=${isolated}`,
				"-v",
				`${dir}:/fixture:ro`,
				"-v",
				`${dirname(dockerBinary)}:/runtime:ro`,
				"debian:12-slim",
				`/runtime/${basename(dockerBinary)}`,
				"serve",
				"--experimental",
				`/fixture/${config}`,
			]
		: [
				"serve",
				"--experimental",
				"--socket-addr",
				`http=127.0.0.1:${publicPort}`,
				"--socket-addr",
				`internal=127.0.0.1:${internalPort}`,
				join(dir, config),
			];
	const child = spawn(command, args, {
		env: { ...process.env, HANDLER_JOB_ISOLATION: String(isolated) },
		stdio: ["ignore", "pipe", "pipe"],
		detached: !dockerBinary,
	});
	let output = "";
	let spawnError: Error | undefined;
	child.on("error", (error: Error) => {
		spawnError = error;
	});
	let markStarted: () => void = () => {};
	const started = new Promise<void>((done) => {
		markStarted = done;
	});
	for (const stream of [child.stdout, child.stderr]) {
		stream?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			if (output.includes("JOB_STARTED")) {
				markStarted();
			}
		});
	}
	const publicUrl = `http://127.0.0.1:${publicPort}`;
	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
			return;
		}
		const exited = once(child, "exit");
		if (dockerBinary) {
			const cleanup = spawn("docker", ["stop", "-t", "1", id], {
				stdio: "ignore",
			});
			await once(cleanup, "exit");
		} else {
			// npm's launcher spawns the actual runtime. Kill our entire test
			// process group so neither launcher nor server is orphaned.
			process.kill(-child.pid, "SIGKILL");
		}
		await exited;
	};
	try {
		for (let attempt = 0; attempt < 100; attempt++) {
			if (spawnError) {
				throw spawnError;
			}
			if (child.exitCode !== null || child.signalCode !== null) {
				throw new Error(output);
			}
			try {
				const response = await fetch(publicUrl, {
					signal: AbortSignal.timeout(200),
				});
				if (response.ok) {
					return {
						process: child,
						publicUrl,
						internalPort,
						get started() {
							return waitForJobStart(started);
						},
						stop,
					};
				}
			} catch {
				/* The test runtime is still binding its sockets. */
			}
			await delay(50);
		}
		throw new Error(`Test runtime did not start: ${output}`);
	} catch (error) {
		await stop();
		throw error;
	}
}

async function fixtures(dir: string): Promise<void> {
	await build({
		entryPoints: {
			private: resolve(import.meta.dirname, "job-ingress.ts"),
			public: resolve(import.meta.dirname, "public-ingress.ts"),
		},
		alias: {
			"@meetploy/shared": resolve(
				import.meta.dirname,
				"../../../packages/shared/src/index.ts",
			),
		},
		outdir: dir,
		outExtension: { ".js": ".mjs" },
		bundle: true,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
	});
	await writeFile(
		join(dir, "core.mjs"),
		`export default { async fetch(request, env) {
 if (new URL(request.url).pathname === "/job") return await env.cpu.fetch(request);
 return new Response("OK");
} };`,
	);
	await writeFile(
		join(dir, "cpu.mjs"),
		`export default { fetch(request) {
 const query = new URL(request.url).searchParams;
 if (!query.has("calibrate")) console.log("JOB_STARTED");
 const iterations = Number(query.get("iterations"));
 let n = 1;
 for (let i = 0; i < iterations; i++) n = Math.imul(n ^ i, 1664525);
 return new Response(String(n));
} };`,
	);
}

async function busy(runtime: Runtime): Promise<PromiseSettledResult<string>> {
	const deliver = async (iterations: number, calibrate = false) => {
		const response = await fetch(
			`http://127.0.0.1:${runtime.internalPort}/job?iterations=${iterations}${calibrate ? "&calibrate=1" : ""}`,
			{
				headers: {
					"X-Ploy-Queue-Message": "local-test-message",
					"X-Ploy-Host": "local-test.example",
				},
				signal: AbortSignal.timeout(30_000),
			},
		);
		return await response.text();
	};
	const [result] = await Promise.allSettled([
		(async () => {
			// Calibrate from the host clock: the runtime freezes Date/performance
			// within a synchronous invocation, and fixed iteration counts are flaky
			// across CI CPUs and heavily contended developer machines.
			const sample = 50_000_000;
			const start = performance.now();
			await deliver(sample, true);
			const elapsed = Math.max(performance.now() - start, 1);
			const iterations = Math.min(
				2_000_000_000,
				Math.max(sample, Math.ceil((sample * 4_000) / elapsed)),
			);
			return await deliver(iterations);
		})(),
	]);
	return result;
}

async function probe(url: string): Promise<string> {
	return await (await fetch(url, { signal: AbortSignal.timeout(500) })).text();
}

describe("background process isolation (real workerd)", () => {
	it("reproduces shared-thread blocking and recovers after CPU work", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ploy-job-isolation-"));
		let runtime: Runtime | undefined;
		try {
			await fixtures(dir);
			runtime = await startRuntime(dir, false, 1);
			const job = busy(runtime);
			await runtime.started;
			await expect(
				probe(`${runtime.publicUrl}/independent-http`),
			).rejects.toThrow();
			await expect(probe(`${runtime.publicUrl}/`)).rejects.toThrow();
			expect((await job).status).toBe("fulfilled");
			expect(await probe(runtime.publicUrl)).toBe("OK");
		} finally {
			await runtime?.stop();
			await rm(dir, { recursive: true, force: true });
		}
	}, 60_000);

	it("keeps HTTP and health responsive while the owning pod's job process is busy", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ploy-job-isolation-"));
		let jobs: Runtime | undefined;
		let http: Runtime | undefined;
		try {
			await fixtures(dir);
			jobs = await startRuntime(dir, false, 1);
			http = await startRuntime(dir, true, jobs.internalPort);
			const job = busy(http);
			await jobs.started;
			await expect(probe(jobs.publicUrl)).rejects.toThrow();
			expect(await probe(`${http.publicUrl}/independent-http`)).toBe("OK");
			for (let i = 0; i < 6; i++) {
				expect(await probe(http.publicUrl)).toBe("OK");
			}
			expect((await job).status).toBe("fulfilled");
			const deadUrl = jobs.publicUrl;
			await jobs.stop();
			await expect(probe(deadUrl)).rejects.toThrow();
			expect(await probe(http.publicUrl)).toBe("OK");
		} finally {
			await Promise.all([http?.stop(), jobs?.stop()]);
			await rm(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
async function waitForJobStart(started: Promise<void>): Promise<void> {
	const controller = new AbortController();
	try {
		await Promise.race([
			started,
			delay(15_000, undefined, { signal: controller.signal }).then(() => {
				throw new Error("Job did not reach the CPU-bound fixture");
			}),
		]);
	} finally {
		controller.abort();
	}
}
