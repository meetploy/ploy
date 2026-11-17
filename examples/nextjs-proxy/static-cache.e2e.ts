import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	readFile,
	readdir,
	mkdir,
	rm,
	writeFile,
	rename,
} from "node:fs/promises";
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
async function assertStaticCacheRuntime(
	cache: "default" | "static" = "static",
) {
	const workingDir = import.meta.dirname;
	const result = await buildFromDirectory({
		projectDir: workingDir,
		projectKind: "dynamic",
		installDir: join(workingDir, "../.."),
		ployConfig:
			cache === "static"
				? { kind: "nextjs", nextjs: { cache } }
				: { kind: "nextjs" },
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
	const cachedPaths = await readdir(cacheRoot, { recursive: true });
	if (cache === "static") {
		const cachedPage = cachedPaths.find((path) =>
			path.endsWith("cached.cache"),
		);
		if (!cachedPage) {
			throw new Error("Prerendered cache asset missing");
		}
		expect(await readFile(join(cacheRoot, cachedPage), "utf-8")).toContain(
			"Build-time cached page",
		);
	} else {
		expect(cachedPaths.some((path) => path.endsWith("cached.cache"))).toBe(
			false,
		);
		expect(
			await readFile(join(workingDir, "open-next.config.ts"), "utf-8"),
		).not.toContain("enableCacheInterception: true");
	}
	// Apps type-check the generated config with their own settings, often
	// create-next-app's ES5 target.
	for (const target of ["es5", "es2022"]) {
		const tsc = spawn(
			process.execPath,
			[
				join(workingDir, "node_modules/typescript/bin/tsc"),
				"--noEmit",
				"--strict",
				"--skipLibCheck",
				"--isolatedModules",
				"--target",
				target,
				"--lib",
				"dom,esnext",
				"--module",
				"esnext",
				"--moduleResolution",
				"bundler",
				"open-next.config.ts",
			],
			{ cwd: workingDir, stdio: ["ignore", "pipe", "pipe"] },
		);
		let output = "";
		tsc.stdout.on("data", (data: Buffer) => (output += data.toString()));
		const [code] = (await once(tsc, "exit")) as [number | null];
		expect(output, target).toBe("");
		expect(code, target).toBe(0);
	}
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
			if (cache === "static") {
				expect(html.headers.get("x-opennext-cache")).toBe("HIT");
			} else {
				expect(html.headers.get("x-opennext-cache")).not.toBe("HIT");
			}
			expect(html.headers.get("x-proxy-hash")).toBeTruthy();
			const htmlText = await html.text();
			expect(htmlText).toContain("Build-time cached page");
			cachedHtml ??= htmlText;
			if (cache === "static") {
				expect(htmlText).toBe(cachedHtml);
			}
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
		if (cache === "static") {
			expect(await drafted.text()).not.toBe(cachedHtml);
		} else {
			await drafted.body?.cancel();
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
			if (cache === "static") {
				expect(image.headers.get("x-opennext-cache")).toBe("HIT");
			}
			expect(Buffer.from(await image.arrayBuffer()).equals(expectedImage)).toBe(
				true,
			);
		}
		for (const path of [
			"/opengraph-image",
			"/eager/opengraph-image",
			"/docs-og/image.png",
			"/docs-og/quick-start/image.png",
		]) {
			const expected = await readFile(
				join(workingDir, ".next/server/app", `${path}.body`),
			);
			const head = await fetch(`${origin}${path}`, {
				method: "HEAD",
				signal: AbortSignal.timeout(10000),
			});
			expect(head.status, path).toBe(200);
			expect(head.headers.get("content-type")).toContain("image/png");
			expect(await head.text()).toBe("");
			for (const method of ["POST", "PUT"]) {
				const unsafe = await fetch(`${origin}${path}`, {
					method,
					headers: {
						"x-http-method-override": "GET",
						"x-request-method": "GET",
					},
				});
				expect(unsafe.status, `${method} ${path}`).toBe(405);
				await unsafe.body?.cancel();
			}
			const deniedImage = await fetch(`${origin}${path}`, {
				redirect: "manual",
				headers: { Cookie: "deny=1" },
			});
			expect(deniedImage.status).toBe(307);
			await deniedImage.body?.cancel();
			for (let attempt = 0; attempt < 2; attempt++) {
				const image = await fetch(`${origin}${path}`);
				expect(image.status, path).toBe(200);
				expect(image.headers.get("x-proxy-hash")).toBeTruthy();
				expect(image.headers.get("content-type")).toContain("image/png");
				expect(Buffer.from(await image.arrayBuffer())).toEqual(expected);
			}
		}
		if (cache === "default") {
			for (const path of ["/request-data", "/isr"]) {
				const first = await fetch(`${origin}${path}`);
				const second = await fetch(`${origin}${path}`);
				expect(first.status).toBe(200);
				expect(second.status).toBe(200);
				expect(await first.text()).not.toBe(await second.text());
			}
			const cachedFetch = async () => {
				const body: { upstream: { nonce: string }; nonce: string } = await (
					await fetch(`${origin}/fetch-cache-regression`)
				).json();
				return body;
			};
			const fetched = await cachedFetch();
			const refetched = await cachedFetch();
			expect(refetched.nonce).not.toBe(fetched.nonce);
			expect(refetched.upstream.nonce).toBe(fetched.upstream.nonce);
			const revalidated = await fetch(
				`${origin}/fetch-cache-regression?revalidate=1`,
			);
			expect(await revalidated.text()).toBe("revalidated");
			expect((await cachedFetch()).upstream.nonce).not.toBe(
				fetched.upstream.nonce,
			);
		}
		const concurrent = await Promise.all(
			Array.from({ length: 8 }, async (_, index) => {
				const method = ["GET", "HEAD", "POST", "PUT"][index % 4];
				const response = await fetch(
					`${origin}${method === "POST" ? "/postable-image-regression" : "/docs-og/image.png"}`,
					{ method },
				);
				if (method === "GET") {
					expect(response.status).toBe(200);
					expect(Buffer.from(await response.arrayBuffer())).toEqual(
						await readFile(
							join(workingDir, ".next/server/app/docs-og/image.png.body"),
						),
					);
					return undefined;
				}
				if (method === "HEAD") {
					expect(response.status).toBe(200);
					expect(await response.text()).toBe("");
					return undefined;
				}
				expect(response.status).toBe(method === "POST" ? 201 : 405);
				if (method === "POST") {
					return await response.json();
				}
				await response.body?.cancel();
				return undefined;
			}),
		);
		const posts = concurrent.filter((value) => value !== undefined);
		expect(posts).toHaveLength(2);
		expect(posts[0]?.method).toBe("POST");
		expect(posts[0]?.nonce).not.toBe(posts[1]?.nonce);
		const unknownFirst = await fetch(`${origin}/docs-og/unknown/image.png`);
		const unknownSecond = await fetch(`${origin}/docs-og/unknown/image.png`);
		expect(unknownFirst.status).toBe(200);
		expect(unknownSecond.status).toBe(200);
		expect(await unknownFirst.text()).not.toBe(await unknownSecond.text());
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
	"serves default immutable images and opt-in static pages without freezing dynamic routes",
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
	const isrPath = join(workingDir, "app/isr");
	const heldIsrPath = join(workingDir, ".isr-regression-fixture");
	let isrHeld = false;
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
		await createRoute("postable-image-regression", {
			"route.ts": `export function GET() { return new Response("dynamic image", { headers: { "content-type": "image/png" } }); }
export function POST() { return Response.json({ method: "POST", nonce: crypto.randomUUID() }, { status: 201 }); }
`,
		});
		await createRoute("fetch-cache-regression", {
			"route.ts": `import { revalidateTag } from "next/cache";
import { connection } from "next/server";
export async function GET(request: Request) {
  await connection();
  const url = new URL(request.url);
  if (url.searchParams.has("revalidate")) {
    revalidateTag("upstream", { expire: 0 });
    return new Response("revalidated");
  }
  const upstream = await fetch(new URL("/request-data", url), { next: { revalidate: 60, tags: ["upstream"] } });
  return Response.json({ upstream: await upstream.json(), nonce: crypto.randomUUID() });
}
`,
		});
		await createRoute("draft-cache-regression", {
			"route.ts": `import { draftMode } from "next/headers";
export async function GET() { (await draftMode()).enable(); return new Response("draft enabled"); }
`,
		});
		await rename(isrPath, heldIsrPath);
		isrHeld = true;
		await assertStaticCacheRuntime();
		await rename(heldIsrPath, isrPath);
		isrHeld = false;
		await assertStaticCacheRuntime("default");
		await rename(isrPath, heldIsrPath);
		isrHeld = true;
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
		if (isrHeld) {
			await rename(heldIsrPath, isrPath);
		}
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
