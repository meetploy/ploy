import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";

import { expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/builder/src/services/build.js";

// Standalone adapter regression: no shared DB, S3, ports, or process cleanup.
// The handler's scoped ASSETS hop and private paths have separate unit coverage.
async function assertStaticCache() {
	const workingDir = import.meta.dirname;
	const result = await buildFromDirectory({
		projectDir: workingDir,
		projectKind: "dynamic",
		installDir: join(workingDir, "../.."),
		ployConfig: { kind: "nextjs", nextjs: { cache: "static" } },
	});
	expect(result.error).toBeUndefined();
	expect(result.success).toBe(true);
	expect(result).toMatchObject({ assetConfig: { binding: "ASSETS" } });
	expect(
		JSON.parse(
			await readFile(join(result.outputDir, "ploy-manifest.json"), "utf-8"),
		),
	).toMatchObject({
		version: 1,
		mainModule: "worker.js",
		assets: { binding: "ASSETS" },
	});
	const cacheRoot = join(workingDir, ".open-next/assets/cdn-cgi/_next_cache");
	const cachedPage = (await readdir(cacheRoot, { recursive: true })).find(
		(path) => path.endsWith("cached.cache"),
	);
	if (!cachedPage) {
		throw new Error("Prerendered cache asset missing");
	}
	expect(await readFile(join(cacheRoot, cachedPage), "utf-8")).toContain(
		"Build-time cached page",
	);
	const socket = createServer();
	socket.listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	if (address === null || typeof address === "string") {
		throw new Error("No test port");
	}
	const port = address.port;
	await new Promise<void>((resolve, reject) =>
		socket.close((error) => (error ? reject(error) : resolve())),
	);
	const child = spawn(
		process.execPath,
		[
			join(workingDir, "node_modules/wrangler/bin/wrangler.js"),
			"dev",
			"--port",
			String(port),
			"--ip",
			"127.0.0.1",
			"--show-interactive-dev-session=false",
		],
		{
			cwd: workingDir,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
		},
	);
	let logs = "";
	child.stdout.on("data", (data: Buffer) => {
		logs += data.toString();
	});
	child.stderr.on("data", (data: Buffer) => {
		logs += data.toString();
	});
	const origin = `http://127.0.0.1:${String(port)}`;
	try {
		let ready = false;
		for (let attempt = 0; attempt < 100; attempt++) {
			if (child.exitCode !== null) {
				throw new Error(logs);
			}
			try {
				const response = await fetch(origin, {
					signal: AbortSignal.timeout(1000),
				});
				await response.body?.cancel();
				ready = true;
				break;
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
		if (!ready) {
			throw new Error(`Adapter did not start: ${logs}`);
		}
		for (let attempt = 0; attempt < 2; attempt++) {
			const html = await fetch(`${origin}/cached`);
			expect(html.status).toBe(200);
			expect(html.headers.get("x-opennext-cache")).toBe("HIT");
			expect(html.headers.get("x-proxy-hash")).toBeTruthy();
			expect(await html.text()).toContain("Build-time cached page");
			const rsc = await fetch(`${origin}/cached?_rsc`, {
				headers: { RSC: "1" },
			});
			expect(rsc.status).toBe(200);
			expect(rsc.headers.get("content-type")).toContain("text/x-component");
			expect(await rsc.text()).toContain("Build-time cached page");
		}
		const denied = await fetch(`${origin}/cached`, {
			redirect: "manual",
			headers: { Cookie: "deny=1" },
		});
		expect(denied.status).toBe(307);
		const redirected = await fetch(`${origin}/cached?redirect=1`, {
			redirect: "manual",
		});
		expect(redirected.status).toBe(307);
		const api = await new Promise<{ status: number | undefined }>(
			(resolve, reject) => {
				httpGet(
					`${origin}/cached`,
					{ headers: { Host: "api.example.test" } },
					(response) => {
						response.resume();
						resolve({ status: response.statusCode });
					},
				).on("error", reject);
			},
		);
		expect(api.status).toBe(404);
		const first = await (await fetch(origin)).text();
		const second = await (await fetch(origin)).text();
		expect(first).toContain("Next.js Proxy Example");
		expect(second).not.toBe(first);
	} finally {
		if (child.exitCode === null) {
			const exited = once(child, "exit");
			child.kill("SIGTERM");
			await exited;
		}
	}
}

test(
	"serves static HTML/RSC hits while preserving middleware and dynamic pages",
	assertStaticCache,
	600000,
);
