import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createGuard, readSettings, type Summary } from "./build-cache.mts";

const servers: Server[] = [];
const listen = async (server: Server) => {
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

afterEach(() => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

/** A guard in front of a cache server, and what reached that server. */
const setUp = async (listener: RequestListener) => {
	const seen: string[] = [];
	const api = await listen(
		createServer((req, res) => {
			seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
			listener(req, res);
		}),
	);
	const guard = await listen(
		createGuard({ api, token: "real", firstByteMs: 300, totalMs: 600 }),
	);
	const call = (path: string, init?: RequestInit) =>
		fetch(`${guard}/v8/artifacts/${path}?slug=ploy`, {
			headers: { authorization: "Bearer guard" },
			...init,
		});
	const summary = async () =>
		(await (await fetch(`${guard}/summary`)).json()) as Summary;
	return { seen, call, summary };
};

describe("the guard of the build cache", () => {
	it("passes entries on with the real token", async () => {
		const entries = new Map<string, [body: Buffer, tag: string]>();
		const { seen, call, summary } = await setUp((req, res) => {
			if (req.method === "PUT") {
				const parts: Buffer[] = [];
				req.on("data", (part: Buffer) => parts.push(part));
				req.on("end", () => {
					const tag = String(req.headers["x-artifact-tag"]);
					entries.set(req.url!, [Buffer.concat(parts), tag]);
					res.writeHead(202).end("{}");
				});
				return;
			}
			const [body, tag] = entries.get(req.url!) ?? [];
			res.writeHead(body ? 200 : 404, tag ? { "x-artifact-tag": tag } : {});
			res.end(body);
		});
		const body = Buffer.alloc(3_000_000, "entry");
		expect((await call("a")).status).toBe(404);
		const headers = { "x-artifact-tag": "signed" };
		const put = await call("a", { method: "PUT", body, headers });
		expect(put.status).toBe(202);
		const get = await call("a");
		expect(get.headers.get("x-artifact-tag")).toBe("signed");
		expect(Buffer.from(await get.arrayBuffer()).equals(body)).toBe(true);
		const counts = { misses: 1, saved: 1 };
		expect(await summary()).toEqual({ ...counts, hits: 1, rejected: 0 });
		expect(seen[0]).toBe("GET /v8/artifacts/a?slug=ploy Bearer real");
		// Turborepo saves an entry again if it did not accept the loaded one.
		await (await call("a", { method: "PUT", body, headers })).text();
		expect(await summary()).toMatchObject({ hits: 0, saved: 2, rejected: 1 });
	});

	it.each<[name: string, listener: RequestListener, problem: string]>([
		["does not answer", () => undefined, "more than 0.3 seconds"],
		["drops the connection", (req) => req.destroy(), "connection failed"],
		["refuses the token", (_, res) => res.writeHead(401).end(), "status 401"],
		["is broken", (_, res) => res.writeHead(500).end(), "status 500"],
		[
			"redirects",
			(_, res) => res.writeHead(302, { location: "/x" }).end(),
			"status 302",
		],
		[
			"loses signatures",
			(_, res) => res.writeHead(200).end("entry"),
			"without its signature",
		],
	])("turns off a cache that %s", async (_name, listener, problem) => {
		const { seen, call, summary } = await setUp(listener);
		const started = Date.now();
		const statuses = await Promise.all(
			["a", "b", "c"].map(async (path) => (await call(path)).status),
		);
		expect(statuses).toEqual([404, 404, 404]);
		const before = seen.length;
		expect((await call("d")).status).toBe(404);
		const put = await call("e", { method: "PUT", body: "entry" });
		expect(put.status).toBe(202);
		expect(Date.now() - started).toBeLessThan(1_500);
		expect(seen.length).toBe(before);
		expect((await summary()).problem).toContain(problem);
	});

	it("turns off a cache that sends an entry too slowly", async () => {
		const { call, summary } = await setUp((_, res) => {
			res.writeHead(200, { "x-artifact-tag": "signed" });
			const timer = setInterval(() => res.write("."), 50);
			res.on("close", () => clearInterval(timer));
		});
		const response = await call("a");
		await expect(response.text()).rejects.toThrow();
		expect((await summary()).problem).toContain("more than 0.6 seconds");
		expect((await call("a")).status).toBe(404);
	});

	it("turns off a cache that takes an entry too slowly", async () => {
		const { call, summary } = await setUp(() => undefined);
		const put = await call("a", { method: "PUT", body: "entry" });
		expect(put.status).toBe(202);
		expect((await summary()).problem).toContain("saving an entry");
	});
});

describe("the settings of the build cache", () => {
	const complete = {
		TURBO_API: "https://cache.example.com",
		TURBO_TEAM: "ploy",
		TURBO_TOKEN: "real-token",
		TURBO_REMOTE_CACHE_SIGNATURE_KEY: "k".repeat(32),
	};

	const run = (command: string, env: NodeJS.ProcessEnv) => {
		const folder = mkdtempSync(join(tmpdir(), "build-cache-"));
		const file = join(folder, "env");
		writeFileSync(file, "");
		const { status, stdout } = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				join(import.meta.dirname, "build-cache.mts"),
				command,
			],
			{
				encoding: "utf8",
				env: { PATH: process.env.PATH, GITHUB_ENV: file, ...env },
			},
		);
		const written = readFileSync(file, "utf8");
		rmSync(folder, { recursive: true });
		return { status, stdout, written };
	};

	it("needs all of them", () => {
		expect(readSettings(complete)).toBeUndefined();
		for (const name of Object.keys(complete)) {
			expect(readSettings({ ...complete, [name]: "" })).toContain(name);
		}
	});

	it("runs without a cache if there are none", () => {
		const { status, stdout, written } = run("start", {});
		expect([status, written]).toEqual([0, ""]);
		expect(stdout).not.toContain("::warning");
		expect(run("report", {})).toEqual({ status: 0, stdout: "", written: "" });
	});

	it("warns if one is missing", () => {
		const { status, stdout, written } = run("start", {
			...complete,
			TURBO_TOKEN: "",
		});
		expect([status, written]).toEqual([0, ""]);
		expect(stdout).toContain("::warning");
	});

	it("keeps the token from the builds and reports a dead server", async () => {
		const { status, stdout, written } = run("start", {
			...complete,
			TURBO_API: "http://127.0.0.1:1",
		});
		expect(status).toBe(0);
		expect(stdout).not.toContain("::warning");
		expect(written).toContain("TURBO_TOKEN=guard\n");
		expect(written).not.toContain("real-token");
		const api = /^TURBO_API=(\S+)$/m.exec(written)![1]!;
		expect((await fetch(`${api}/v8/artifacts/a?slug=ploy`)).status).toBe(404);
		const report = run("report", { TURBO_API: api });
		expect(report.status).toBe(0);
		expect(report.stdout).toContain("connection failed");
		await expect(fetch(`${api}/summary`)).rejects.toThrow();
	});
});
