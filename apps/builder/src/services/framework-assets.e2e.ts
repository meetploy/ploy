import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { expect, test } from "vitest";

import { buildNextJsProject, setupNextJsProject } from "./build-nextjs.js";
import { buildNuxtProject, setupNuxtProject } from "./build-nuxt.js";

const exec = promisify(execFile);
const packageManager = {
	name: "pnpm" as const,
	installCommand: "pnpm install --frozen-lockfile",
	lockfile: "pnpm-lock.yaml",
};

async function fixture(files: Record<string, string>) {
	const dir = await mkdtemp(join(tmpdir(), "ploy-framework-assets-e2e-"));
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(dir, path)), { recursive: true });
		await writeFile(join(dir, path), content);
	}
	return dir;
}

async function assertRuntime(
	dir: string,
	check: (origin: string) => Promise<void>,
) {
	const socket = createServer();
	socket.listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	if (!address || typeof address === "string") {
		throw new Error("No test port");
	}
	await new Promise<void>((done, reject) =>
		socket.close((error) => (error ? reject(error) : done())),
	);
	const child = spawn(
		process.execPath,
		[
			join(dir, "node_modules/wrangler/bin/wrangler.js"),
			"dev",
			"--local",
			"--port",
			String(address.port),
			"--ip",
			"127.0.0.1",
			"--show-interactive-dev-session=false",
		],
		{
			cwd: dir,
			detached: true,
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
	const origin = `http://127.0.0.1:${String(address.port)}`;
	try {
		let ready = false;
		for (let attempt = 0; attempt < 200; attempt++) {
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
				await new Promise((done) => setTimeout(done, 100));
			}
		}
		if (!ready) {
			throw new Error(`Framework did not start: ${logs}`);
		}
		await check(origin);
	} finally {
		if (child.exitCode === null) {
			const exited = once(child, "exit");
			process.kill(-child.pid!, "SIGTERM");
			await exited;
		}
	}
}

async function assertAsset(origin: string, path: string, missingStatus = 404) {
	const asset = await fetch(`${origin}${path}`);
	expect(asset.status).toBe(200);
	const etag = asset.headers.get("etag");
	expect(etag).toBeTruthy();
	expect(await asset.text()).toContain("public fixture");
	for (const method of ["GET", "HEAD"]) {
		const conditional = await fetch(`${origin}${path}`, {
			method,
			headers: { "If-None-Match": etag! },
			signal: AbortSignal.timeout(5000),
		});
		expect(conditional.status).toBe(304);
		expect(await conditional.text()).toBe("");
	}
	const head = await fetch(`${origin}${path}`, {
		method: "HEAD",
		signal: AbortSignal.timeout(5000),
	});
	expect(head.status).toBe(200);
	expect(await head.text()).toBe("");
	const api = await fetch(`${origin}/api/data.json`);
	expect(api.status).toBe(200);
	expect(await api.json()).toEqual({ source: "server route" });
	const missing = await fetch(`${origin}/missing.js`);
	expect(missing.status).toBe(missingStatus);
	if (missingStatus === 200) {
		expect(await missing.text()).toContain("Nuxt asset fixture");
	} else {
		await missing.body?.cancel();
	}
}

async function assertNextFrameworkAssets() {
	const dir = await fixture({
		"package.json": JSON.stringify({
			name: "next-asset-fixture",
			type: "module",
			scripts: { build: "next build" },
			dependencies: { next: "16.4.0", react: "19.3.0", "react-dom": "19.3.0" },
			devDependencies: {
				"@opennextjs/cloudflare": "1.20.10",
				"@types/node": "22.15.30",
				"@types/react": "19.2.9",
				"@types/react-dom": "19.2.3",
				typescript: "7.1.2",
				wrangler: "4.149.0",
			},
		}),
		"next.config.ts": "export default { output: 'standalone' };",
		"app/layout.tsx":
			"export default function Layout({children}: {children: React.ReactNode}) { return <html><body>{children}</body></html>; }",
		"app/page.tsx":
			"export default function Page() { return <main>Next asset fixture</main>; }",
		"app/api/data.json/route.ts":
			"export function GET() { return Response.json({source:'server route'}); }",
		"public/protected.txt": "public fixture",
		"proxy.ts": `import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
export default function proxy(request: NextRequest) {
 if (request.cookies.get('deny')?.value === '1') return new NextResponse('Denied', {status:403});
 const response = NextResponse.next(); response.headers.set('x-fixture-middleware','passed'); return response;
}
export const config = {matcher:['/protected.txt']};`,
	});
	try {
		await exec("pnpm", ["install", "--ignore-workspace"], {
			cwd: dir,
			maxBuffer: 4 * 1024 * 1024,
			timeout: 300000,
		});
		const options = {
			workingDir: dir,
			projectDir: dir,
			buildCommandDir: dir,
			packageManager,
		};
		await setupNextJsProject(options);
		const result = await buildNextJsProject(options, "next.config.ts");
		expect(result.assetConfig).toMatchObject({
			binding: "ASSETS",
			runWorkerFirst: true,
			htmlHandling: "none",
		});
		expect(
			JSON.parse(
				await readFile(join(result.outputDir, "ploy-manifest.json"), "utf-8"),
			),
		).toMatchObject({ assets: result.assetConfig });
		await assertRuntime(dir, async (origin) => {
			await assertAsset(origin, "/protected.txt");
			const asset = await fetch(`${origin}/protected.txt`);
			expect(asset.headers.get("x-fixture-middleware")).toBe("passed");
			const etag = asset.headers.get("etag")!;
			await asset.body?.cancel();
			for (const method of ["GET", "HEAD"]) {
				const denied = await fetch(`${origin}/protected.txt`, {
					method,
					headers: { Cookie: "deny=1", "If-None-Match": etag },
					signal: AbortSignal.timeout(5000),
				});
				expect(denied.status).toBe(403);
				await denied.body?.cancel();
			}
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function assertNuxtFrameworkAssets() {
	const dir = await fixture({
		"package.json": JSON.stringify({
			name: "nuxt-asset-fixture",
			private: true,
			type: "module",
			dependencies: { nuxt: "3.17.5" },
			devDependencies: { wrangler: "4.149.0" },
			pnpm: { overrides: { nitropack: "2.13.1" } },
		}),
		"nuxt.config.ts":
			"export default defineNuxtConfig({nitro:{preset:'cloudflare_module'},devtools:{enabled:false}});",
		"app.vue": "<template><main>Nuxt asset fixture</main></template>",
		"public/logo.svg":
			'<svg xmlns="http://www.w3.org/2000/svg"><text y="20">public fixture</text></svg>',
		"server/api/data.json.get.ts":
			"export default defineEventHandler(() => ({source:'server route'}));",
		"server/middleware/deny.ts":
			"export default defineEventHandler(event => { if (getHeader(event,'x-deny') === '1') throw createError({statusCode:403}); });",
	});
	try {
		await exec("pnpm", ["install", "--ignore-workspace"], {
			cwd: dir,
			maxBuffer: 4 * 1024 * 1024,
			timeout: 300000,
		});
		const options = {
			workingDir: dir,
			projectDir: dir,
			buildCommandDir: dir,
			packageManager,
		};
		await setupNuxtProject(options, "nuxt.config.ts");
		const result = await buildNuxtProject(options);
		expect(result.assetsDir).toBe(join(dir, ".output/public"));
		expect(
			JSON.parse(
				await readFile(join(result.outputDir, "ploy-manifest.json"), "utf-8"),
			),
		).toMatchObject({
			mainModule: "index.js",
			assets: { binding: "ASSETS", runWorkerFirst: true },
		});
		await assertRuntime(dir, async (origin) => {
			// Without pages, Nuxt renders the app for unmatched navigation paths.
			await assertAsset(origin, "/logo.svg", 200);
			const denied = await fetch(`${origin}/api/data.json`, {
				headers: { "x-deny": "1" },
			});
			expect(denied.status).toBe(403);
			await denied.body?.cancel();
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test(
	"Next ASSETS runs after auth middleware, including conditional and HEAD requests",
	assertNextFrameworkAssets,
	600000,
);
test(
	"Nuxt public output and dotted server routes keep Nitro routing semantics",
	assertNuxtFrameworkAssets,
	600000,
);
