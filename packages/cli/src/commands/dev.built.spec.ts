import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
let project: string;
let child: ChildProcess | undefined;

beforeEach(async () => {
	project = await mkdtemp(join(tmpdir(), "ploy-static-dev-"));
	await mkdir(join(project, ".git"));
});

afterEach(async () => {
	if (child && child.exitCode === null && child.signalCode === null) {
		const exited = once(child, "exit");
		child.kill("SIGTERM");
		await exited;
	}
	child = undefined;
	await rm(project, { recursive: true, force: true });
});

async function preview(...args: string[]): Promise<string> {
	const proc = spawn(
		process.execPath,
		[cli, "dev", "--host", "127.0.0.1", "--port", "0", ...args],
		{ cwd: project },
	);
	child = proc;
	return await new Promise((resolve, reject) => {
		let output = "";
		proc.on("error", reject);
		proc.on("exit", () => reject(new Error(output)));
		proc.stderr.on("data", (data: Buffer) => {
			output += data.toString();
		});
		proc.stdout.on("data", (data: Buffer) => {
			output += data.toString();
			const match = /Static site at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
			if (match) {
				resolve(match[1]);
			}
		});
	});
}

describe("ploy dev for static sites", () => {
	it("previews an export instead of starting Next.js, routes pages and serves fresh files", async () => {
		const out = join(project, "site", "dist");
		await mkdir(join(out, "docs"), { recursive: true });
		await writeFile(
			join(project, "preview.yaml"),
			"kind: static\nbase: site\nout: dist\nagentRules: false\ndev: { port: 8888 }\n",
		);
		await writeFile(
			join(project, "next.config.ts"),
			'throw new Error("must not run")',
		);
		await writeFile(join(out, "index.html"), "home");
		await writeFile(join(out, "about.html"), "about");
		await writeFile(join(out, "docs", "index.html"), "docs");
		await writeFile(join(out, "docs", "404.html"), "docs missing");
		await writeFile(join(out, "my logo.PNG"), "image");

		const url = await preview("--config", "preview.yaml");
		expect(await (await fetch(url)).text()).toBe("home");
		expect(existsSync(join(project, ".ploy"))).toBe(false);
		const about = await fetch(`${url}/about`);
		expect(about.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(about.headers.get("cache-control")).toBe("no-store");
		expect(await about.text()).toBe("about");
		const directory = await fetch(`${url}/docs?q=1`, { redirect: "manual" });
		expect(directory.status).toBe(308);
		expect(directory.headers.get("location")).toBe("/docs/?q=1");
		expect(await (await fetch(`${url}/docs/`)).text()).toBe("docs");
		const missing = await fetch(`${url}/docs/missing`);
		expect(missing.status).toBe(404);
		expect(await missing.text()).toBe("docs missing");
		const head = await fetch(`${url}/my%20logo.PNG`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-type")).toBe("image/png");
		expect(head.headers.get("content-length")).toBe("5");
		expect(await head.text()).toBe("");
		const post = await fetch(url, { method: "POST" });
		expect(post.status).toBe(405);
		expect(post.headers.get("allow")).toBe("GET, HEAD");
		await writeFile(join(out, "about.html"), "changed");
		expect(await (await fetch(`${url}/about`)).text()).toBe("changed");
	});

	it("waits for the first build and respects the configured fallback", async () => {
		await writeFile(
			join(project, "ploy.yaml"),
			"kind: static\nagentRules: false\nassets:\n  not_found_handling: single-page-application\n",
		);
		const url = await preview();
		const waiting = await fetch(url);
		expect(waiting.status).toBe(503);
		expect(await waiting.text()).toContain("Run your build");
		const out = join(project, "out");
		await mkdir(out);
		await writeFile(join(out, "index.html"), "app");
		await writeFile(join(out, "404.html"), "missing");
		const nav = await fetch(`${url}/users/john.doe`, {
			headers: { Accept: "text/html" },
		});
		expect(await nav.text()).toBe("app");
		expect((await fetch(`${url}/app.js`)).status).toBe(404);
		expect(
			(
				await fetch(`${url}/api/posts`, {
					headers: { Accept: "application/json" },
				})
			).status,
		).toBe(404);
	});

	it("never exposes private files, path escapes or symlinks, including after rebuilds", async () => {
		await writeFile(
			join(project, "ploy.yaml"),
			"kind: static\nagentRules: false\nassets:\n  not_found_handling: none\n",
		);
		const out = join(project, "out");
		await mkdir(join(out, ".well-known"), { recursive: true });
		await writeFile(join(out, ".well-known", "test.txt"), "ok");
		await writeFile(join(out, ".env.local"), "private");
		await writeFile(join(project, "private.txt"), "private");
		await symlink(project, join(out, "link"), "dir");
		const url = await preview();
		expect(await (await fetch(`${url}/.well-known/test.txt`)).text()).toBe(
			"ok",
		);
		for (const path of [
			"/.env.local",
			"/%2eenv.local",
			"/link/private.txt",
			"/..%2fprivate.txt",
			"/..%5cprivate.txt",
		]) {
			expect((await fetch(url + path)).status).toBe(404);
		}
		expect((await fetch(`${url}/bad%xx`)).status).toBe(400);
		await rename(out, join(project, "old"));
		await symlink(project, out, "dir");
		expect((await fetch(`${url}/private.txt`)).status).toBe(503);
	});

	it("roots base at the project outside a Git checkout", async () => {
		await rm(join(project, ".git"), { recursive: true });
		await writeFile(
			join(project, "ploy.yaml"),
			"kind: static\nbase: docs\nagentRules: false\n",
		);
		await mkdir(join(project, "docs", "out"), { recursive: true });
		await writeFile(join(project, "docs", "out", "index.html"), "local");
		expect(await (await fetch(await preview())).text()).toBe("local");
	});

	it("rejects a linked base even if the output itself is not a link", async () => {
		await mkdir(join(project, "other", "site", "out"), { recursive: true });
		await symlink(join(project, "other"), join(project, "linked"), "dir");
		await writeFile(
			join(project, "ploy.yaml"),
			"kind: static\nbase: linked/site\nagentRules: false\n",
		);
		await expect(preview()).rejects.toThrow(/symbolic links/);
	});

	it("rejects serving the whole project", async () => {
		await writeFile(
			join(project, "ploy.yaml"),
			"kind: static\nagentRules: false\nout: .\n",
		);
		await expect(preview()).rejects.toThrow(/out/);
	});
});

it("runs a selected static workspace project from its own directory", async () => {
	const site = join(project, "docs");
	await mkdir(join(site, "out"), { recursive: true });
	await writeFile(join(project, "ploy-workspace.yaml"), "{}\n");
	await writeFile(
		join(site, "ploy.yaml"),
		"kind: static\nbuild: pnpm build\nagentRules: false\n",
	);
	await writeFile(join(site, "out", "index.html"), "workspace site");
	const url = await preview("--project", "docs", "--dashboard-port", "0");
	expect(await (await fetch(url)).text()).toBe("workspace site");
});

it("uses static redirect and header rules even before the first build", async () => {
	await writeFile(
		join(project, "ploy.yaml"),
		`kind: static
agentRules: false
assets:
  headers:
    /new:
      X-Preview: site
  redirects:
    - from: /old
      to: /new
      status: 307
`,
	);
	const url = await preview();
	const redirect = await fetch(`${url}/old?q=1`, { redirect: "manual" });
	expect(redirect.status).toBe(307);
	expect(redirect.headers.get("location")).toBe("/new?q=1");
	expect((await fetch(`${url}/old`, { method: "POST" })).status).toBe(405);
	await mkdir(join(project, "out"));
	await writeFile(join(project, "out", "new.html"), "new");
	const response = await fetch(`${url}/new`);
	expect(response.headers.get("x-preview")).toBe("site");
	expect(await response.text()).toBe("new");
});
