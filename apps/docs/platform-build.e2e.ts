import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
	mkdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	buildNextJsProject,
	setupNextJsProject,
} from "../builder/src/services/build-nextjs.js";
import { readPloyConfigFromDirectory } from "../builder/src/services/ploy-config.js";

import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";

/**
 * Builds the docs the way a deployment does and requests them from that output.
 * There, a route handler runs on every request even if Next.js prerendered it,
 * and the files of this folder do not exist. `next start` hides both.
 */

const app = import.meta.dirname;
const repository = join(app, "../..");
const adapterModules = join(repository, "examples/nextjs-proxy/node_modules");

const nextConfig = join(app, "next.config.mjs");

const created: string[] = [];
let originalNextConfig = "";
let server: ChildProcess | undefined;
let origin = "";
let logs = "";

/** The builder installs these two; linking them leaves the lock file alone. */
async function linkAdapter() {
	const links = {
		"@opennextjs/cloudflare": "@opennextjs/cloudflare",
		wrangler: "wrangler",
		".bin/wrangler": "wrangler/bin/wrangler.js",
	};
	for (const [name, target] of Object.entries(links)) {
		const link = join(app, "node_modules", name);
		if (existsSync(link)) {
			continue;
		}
		await mkdir(dirname(link), { recursive: true });
		await symlink(await realpath(join(adapterModules, target)), link);
		created.push(link);
	}
}

async function freePort() {
	const socket = createServer();
	socket.listen(0, "127.0.0.1");
	await once(socket, "listening");
	const { port } = socket.address() as AddressInfo;
	socket.close();
	await once(socket, "close");
	return port;
}

async function start() {
	const port = await freePort();
	origin = `http://127.0.0.1:${String(port)}`;
	const child = spawn(
		process.execPath,
		[
			join(app, "node_modules/wrangler/bin/wrangler.js"),
			"dev",
			"--port",
			String(port),
			"--ip",
			"127.0.0.1",
			"--show-interactive-dev-session=false",
		],
		{
			cwd: app,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
		},
	);
	server = child;
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (data: Buffer) => {
			logs += data.toString();
		});
	}
	for (let attempt = 0; attempt < 120; attempt++) {
		if (child.exitCode !== null) {
			break;
		}
		const ready = await fetch(`${origin}/robots.txt`, {
			signal: AbortSignal.timeout(5000),
		}).then(
			(response) => response.ok,
			() => false,
		);
		if (ready) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`The build did not start: ${logs}`);
}

async function read(path: string) {
	const response = await fetch(`${origin}${path}`);
	return {
		status: response.status,
		type: response.headers.get("content-type"),
		text: await response.text(),
	};
}

async function notOk(paths: Iterable<string>) {
	const failed: string[] = [];
	for (const path of new Set(paths)) {
		const { status } = await read(path);
		if (status !== 200) {
			failed.push(`${String(status)} ${path}`);
		}
	}
	return failed;
}

describe("docs as deployed", () => {
	beforeAll(async () => {
		originalNextConfig = await readFile(nextConfig, "utf8");
		for (const file of ["open-next.config.ts", "wrangler.json", ".wrangler"]) {
			if (!existsSync(join(app, file))) {
				created.push(join(app, file));
			}
		}
		const ployConfig = await readPloyConfigFromDirectory(app);
		if (!ployConfig?.build) {
			throw new Error("ploy.yaml has no build command");
		}
		// The command also runs `pnpm install`, which can remove linked packages.
		await promisify(execFile)("sh", ["-c", ployConfig.build], {
			cwd: repository,
			env: { ...process.env, NODE_ENV: "production" },
			maxBuffer: 50 * 1024 * 1024,
		});
		await linkAdapter();
		const options = {
			workingDir: app,
			projectDir: app,
			buildCommandDir: repository,
			packageManager: {
				name: "pnpm" as const,
				installCommand: "pnpm install",
				lockfile: "pnpm-lock.yaml",
			},
			customBuildCommand: "test -f apps/docs/.next/BUILD_ID",
			ployConfig,
		};
		await setupNextJsProject(options);
		await buildNextJsProject(options, "next.config.mjs");
		await start();
	}, 900_000);

	afterAll(async () => {
		if (server?.exitCode === null) {
			const exited = once(server, "exit");
			server.kill("SIGTERM");
			await exited;
		}
		if (originalNextConfig) {
			await writeFile(nextConfig, originalNextConfig);
		}
		await Promise.all(
			created.map((path) => rm(path, { force: true, recursive: true })),
		);
	});

	it("serves the agent skill and an index with its digest", async () => {
		const path = "/.well-known/agent-skills/ploy/SKILL.md";
		const skill = await read(path);
		expect(skill.status, logs).toBe(200);
		expect(skill.type).toContain("text/markdown");
		expect(skill.text).toBe(
			await readFile(join(app, "skills/ploy/SKILL.md"), "utf8"),
		);

		const index = await read("/.well-known/agent-skills/index.json");
		expect(index.status).toBe(200);
		expect(index.type).toContain("application/json");
		expect(JSON.parse(index.text)).toMatchObject({
			skills: [
				{
					name: "ploy",
					url: path,
					digest: `sha256:${createHash("sha256").update(skill.text).digest("hex")}`,
				},
			],
		});
	});

	it("serves every page as markdown", async () => {
		const sitemap = await read("/sitemap.xml");
		const pages = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
			(match) => new URL(match[1] ?? "").pathname,
		);
		expect(pages.length).toBeGreaterThan(50);
		expect(
			await notOk(pages.map((path) => `${path === "/" ? "/index" : path}.md`)),
		).toEqual([]);
	});

	it("answers every docs address in llms.txt and the setup prompt", async () => {
		const files = ["/llms.txt", "/agent-setup/prompt.md"];
		const texts = await Promise.all(files.map(read));
		expect(texts.map(({ status }) => status)).toEqual([200, 200]);
		const paths = texts.flatMap(({ text }) =>
			[...text.matchAll(/https:\/\/docs\.meetploy\.com[^\s)\]"'`<>]*/g)].map(
				(match) => new URL(match[0].replace(/[.,:;]+$/, "")).pathname,
			),
		);
		expect(paths.length).toBeGreaterThan(20);
		expect(await notOk([...paths, "/llms-full.txt"])).toEqual([]);
	});
});
