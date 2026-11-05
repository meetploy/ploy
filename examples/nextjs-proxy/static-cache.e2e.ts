import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, mkdir, rm, writeFile } from "node:fs/promises";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";

import { expect, test } from "vitest";

import {
	buildNextJsProject,
	setupNextJsProject,
} from "../../apps/builder/src/services/build-nextjs.js";
import { buildFromDirectory } from "../../apps/builder/src/services/build.js";

// Standalone adapter regression: no shared DB, S3, ports, or process cleanup.
// The handler's scoped ASSETS hop and private paths have separate unit coverage.
async function assertStaticCacheRuntime() {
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
		let cachedHtml: string | undefined;
		for (let attempt = 0; attempt < 2; attempt++) {
			const html = await fetch(`${origin}/cached`);
			expect(html.status).toBe(200);
			expect(html.headers.get("x-opennext-cache")).toBe("HIT");
			expect(html.headers.get("x-proxy-hash")).toBeTruthy();
			const htmlText = await html.text();
			expect(htmlText).toContain("Build-time cached page");
			cachedHtml ??= htmlText;
			expect(htmlText).toBe(cachedHtml);
			const rsc = await fetch(`${origin}/cached?_rsc`, {
				headers: { RSC: "1" },
			});
			expect(rsc.status).toBe(200);
			expect(rsc.headers.get("content-type")).toContain("text/x-component");
			expect(await rsc.text()).toContain("Build-time cached page");
		}
		const draft = await fetch(`${origin}/draft-cache-regression`);
		const cookie = draft.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		expect(cookie).toContain("__prerender_bypass=");
		const drafted = await fetch(`${origin}/cached`, {
			headers: { Cookie: cookie },
		});
		expect(drafted.status).toBe(200);
		expect(drafted.headers.get("x-opennext-cache")).not.toBe("HIT");
		expect(await drafted.text()).not.toBe(cachedHtml);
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
		const expectedImage = await readFile(
			join(
				workingDir,
				".next/server/app/og-cache-regression/opengraph-image.body",
			),
		);
		for (let attempt = 0; attempt < 2; attempt++) {
			const image = await fetch(
				`${origin}/og-cache-regression/opengraph-image`,
			);
			expect(image.status).toBe(200);
			expect(image.headers.get("content-type")).toContain("image/png");
			expect(image.headers.get("x-opennext-cache")).toBe("HIT");
			expect(Buffer.from(await image.arrayBuffer()).equals(expectedImage)).toBe(
				true,
			);
		}
		const dynamicFirst = await (
			await fetch(`${origin}/dynamic-cache-regression`)
		).text();
		const dynamicSecond = await (
			await fetch(`${origin}/dynamic-cache-regression`)
		).text();
		expect(dynamicFirst).not.toBe(dynamicSecond);
		const rewritten = await fetch(`${origin}/old`);
		expect(rewritten.status).toBe(200);
		expect(rewritten.headers.get("x-proxy-hash")).toBeTruthy();
		expect(await rewritten.text()).toContain("Next.js Proxy Example");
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
async function assertStaticCache() {
	const workingDir = import.meta.dirname;
	const configPath = join(workingDir, "open-next.config.ts");
	const originalConfig = await readFile(configPath, "utf-8").catch(
		(error: unknown) => {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw error;
			}
			return undefined;
		},
	);
	const createdRoutes: string[] = [];
	async function createRoute(name: string, files: Record<string, string>) {
		const directory = join(workingDir, "app", name);
		await mkdir(directory);
		createdRoutes.push(directory);
		for (const [file, source] of Object.entries(files)) {
			await writeFile(join(directory, file), source);
		}
	}
	const markerPath = join(workingDir, "ploy-config-used.txt");
	const options = {
		workingDir,
		buildCommandDir: workingDir,
		projectDir: workingDir,
		packageManager: {
			name: "pnpm" as const,
			installCommand: "pnpm install",
			lockfile: "pnpm-lock.yaml",
		},
	};
	try {
		await rm(configPath, { force: true });
		await createRoute("og-cache-regression", {
			"page.tsx":
				"export default function Page() { return <p>OG fixture</p>; }",
			"opengraph-image.tsx": `import { ImageResponse } from "next/og";
export const dynamic = "force-static";
export default function Image() {
  return new ImageResponse(<div style={{ display: "flex", background: "white", color: "black", fontSize: 24 }}>Built {Date.now()}</div>, { width: 400, height: 200 });
}
`,
		});
		await createRoute("dynamic-cache-regression", {
			"route.ts": `export const dynamic = "force-dynamic";
export async function GET() { return new Response(crypto.randomUUID()); }
`,
		});
		await createRoute("draft-cache-regression", {
			"route.ts": `import { draftMode } from "next/headers";
export async function GET() { (await draftMode()).enable(); return new Response("draft enabled"); }
`,
		});
		await assertStaticCacheRuntime();
		const customConfig = `import { defineCloudflareConfig } from "@opennextjs/cloudflare";
const config = defineCloudflareConfig({});
config.buildCommand = "echo preserved > ploy-config-used.txt";
export default config;
`;
		await writeFile(configPath, customConfig);
		await setupNextJsProject(options);
		await buildNextJsProject(options, "next.config.mjs");
		expect(await readFile(configPath, "utf-8")).toBe(customConfig);
		expect((await readFile(markerPath, "utf-8")).trim()).toBe("preserved");
		await rm(configPath);
		await createRoute("isr-regression", {
			"page.tsx":
				"export const revalidate = 1;\nexport default function Page() { return <p>ISR {Date.now()}</p>; }\n",
		});
		await setupNextJsProject({
			...options,
			ployConfig: { kind: "nextjs", nextjs: { cache: "static" } },
		});
		await expect(
			buildNextJsProject(
				{
					...options,
					ployConfig: { kind: "nextjs", nextjs: { cache: "static" } },
				},
				"next.config.mjs",
			),
		).rejects.toThrow("does not support ISR");
	} finally {
		if (originalConfig === undefined) {
			await rm(configPath, { force: true });
		} else {
			await writeFile(configPath, originalConfig);
		}
		for (const directory of createdRoutes) {
			await rm(directory, { recursive: true });
		}
		await rm(markerPath, { force: true });
	}
}
