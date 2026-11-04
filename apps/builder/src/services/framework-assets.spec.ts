import { mkdtemp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { runInNewContext } from "node:vm";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { execStream } from "@/utils/exec-stream.js";

import {
	patchOpenNextAssetResolver,
	setupNextJsProject,
} from "./build-nextjs.js";
import { buildNuxtProject, setupNuxtProject } from "./build-nuxt.js";
import { writeFrameworkAssetManifest } from "./framework-assets.js";

vi.mock("@/utils/exec-stream.js", () => ({
	execStream: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
}));

describe("framework asset manifests", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "ploy-framework-assets-"));
		await mkdir(join(dir, "node_modules/@opennextjs/cloudflare"), {
			recursive: true,
		});
		await mkdir(join(dir, "node_modules/wrangler"), { recursive: true });
		await mkdir(join(dir, "dist"), { recursive: true });
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});
	function options(runWorkerFirst?: boolean | string[]) {
		return {
			workingDir: dir,
			buildCommandDir: dir,
			projectDir: dir,
			packageManager: {
				name: "pnpm" as const,
				installCommand: "pnpm install --frozen-lockfile",
				lockfile: "pnpm-lock.yaml",
			},
			ployConfig: { assets: { run_worker_first: runWorkerFirst } },
		};
	}
	it.each([undefined, false, ["/private/*", "!/private/public/*"]])(
		"keeps framework routing before assets by default and preserves explicit worker-first rules: %s",
		async (rules) => {
			for (const setup of [
				setupNextJsProject,
				(opts: ReturnType<typeof options>) =>
					setupNuxtProject(opts, "nuxt.config.ts"),
			]) {
				await setup(options(rules));
				const config = JSON.parse(
					await readFile(join(dir, "wrangler.json"), "utf-8"),
				) as { assets: { run_worker_first: boolean | string[] } };
				expect(config.assets.run_worker_first).toEqual(rules ?? true);
			}
			const assets = await writeFrameworkAssetManifest(
				join(dir, "dist"),
				"worker.js",
				options(rules).ployConfig,
			);
			expect(assets).toEqual({
				binding: "ASSETS",
				runWorkerFirst: rules ?? true,
				htmlHandling: "none",
			});
			expect(
				JSON.parse(
					await readFile(join(dir, "dist/ploy-manifest.json"), "utf-8"),
				),
			).toEqual({ version: 1, mainModule: "worker.js", assets });
		},
	);
	it("uses Nuxt public output instead of probing an unrelated OpenNext directory", async () => {
		const result = await buildNuxtProject(options());
		expect(result).toEqual({
			outputDir: join(dir, "dist"),
			assetsDir: join(dir, ".output/public"),
			assetConfig: {
				binding: "ASSETS",
				runWorkerFirst: true,
				htmlHandling: "none",
			},
		});
		expect(
			JSON.parse(
				await readFile(join(result.outputDir, "ploy-manifest.json"), "utf-8"),
			),
		).toMatchObject({ mainModule: "index.js", assets: result.assetConfig });
	});
	it("patches the OpenNext GET 304 null-body guard idempotently", async () => {
		const path = join(
			dir,
			"node_modules/@opennextjs/cloudflare/dist/api/overrides/asset-resolver/index.js",
		);
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(
			path,
			`function getResponseBody(method, response) {
			if (method === "HEAD") { return null; }
			return response.body || new ReadableStream();
		}`,
		);
		await patchOpenNextAssetResolver([dir, dir]);
		const source = await readFile(path, "utf-8");
		await patchOpenNextAssetResolver([dir]);
		expect(await readFile(path, "utf-8")).toBe(source);
		const body = runInNewContext(`${source}; getResponseBody`, {
			ReadableStream,
		}) as (method: string, response: Response) => ReadableStream | null;
		expect(body("GET", new Response(null, { status: 304 }))).toBeNull();
		expect(body("HEAD", new Response(null))).toBeNull();
		const response = new Response("asset");
		expect(body("GET", response)).toBe(response.body);
	});
});
async function assertNuxtCompatibilityEnvironment() {
	const dir = await mkdtemp(join(tmpdir(), "ploy-nuxt-compat-"));
	try {
		await mkdir(join(dir, "dist"));
		for (const date of [undefined, "2026-01-01"]) {
			vi.mocked(execStream).mockClear();
			await buildNuxtProject({
				workingDir: dir,
				projectDir: dir,
				buildCommandDir: dir,
				packageManager: {
					name: "pnpm",
					installCommand: "pnpm install",
					lockfile: "pnpm-lock.yaml",
				},
				environmentVariables: date ? { COMPATIBILITY_DATE: date } : undefined,
			});
			expect(execStream).toHaveBeenCalledWith(
				expect.stringContaining("nuxt build"),
				expect.objectContaining({
					env: expect.objectContaining({
						NITRO_PRESET: "cloudflare_module",
						COMPATIBILITY_DATE: date ?? "2025-04-02",
					}),
				}),
			);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

it(
	"uses the modern Nitro assets preset while preserving an explicit compatibility date",
	assertNuxtCompatibilityEnvironment,
);
