import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadableStream } from "node:stream/web";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	createGuard,
	MAX_ENTRY_BYTES,
	readSettings,
	type Summary,
} from "./build-cache.mts";

const servers: Server[] = [];
const listen = async (server: Server) => {
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

afterEach(() => {
	vi.useRealTimers();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

/** A guard in front of a cache server, and what reached that server. */
const setUp = async (
	listener: RequestListener,
	limits: object = { firstByteMs: 300, loadMs: 600, saveMs: 600 },
) => {
	const seen: string[] = [];
	const api = await listen(
		createServer((req, res) => {
			seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
			listener(req, res);
		}),
	);
	const guard = await listen(createGuard({ api, token: "real", ...limits }));
	const call = (path: string, init?: RequestInit) =>
		fetch(`${guard}/v8/artifacts/${path}?slug=ploy`, {
			headers: { authorization: "Bearer guard" },
			...init,
		});
	const summary = async () =>
		(await (await fetch(`${guard}/summary`)).json()) as Summary;
	return { seen, call, summary };
};

/** Has every entry, but fails to save one. */
const failingSaves =
	(status: number, ms = 0): RequestListener =>
	(req, res) => {
		if (req.method !== "PUT") {
			res.writeHead(200, { "x-artifact-tag": "signed" }).end("entry");
			return;
		}
		req.resume();
		setTimeout(() => res.writeHead(status).end(), ms).unref();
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
		const counts = { misses: 1, saved: 1, notSaved: 0, tooLarge: 0 };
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

	it.each([412, 429, 503])(
		"goes on after status %i for a save",
		async (status) => {
			const { call, summary } = await setUp(failingSaves(status));
			const put = await call("a", { method: "PUT", body: "entry" });
			expect(put.status).toBe(202);
			const get = await call("b");
			expect([get.status, await get.text()]).toEqual([200, "entry"]);
			const counts = { misses: 0, saved: 0, rejected: 0, tooLarge: 0 };
			expect(await summary()).toEqual({ ...counts, hits: 1, notSaved: 1 });
			await call("b", { method: "PUT", body: "entry" });
			expect(await summary()).toMatchObject({ hits: 0, rejected: 1 });
		},
	);

	it.each([412, 429, 503])(
		"turns off after status %i for a read",
		async (status) => {
			const { call, summary } = await setUp((_, res) =>
				res.writeHead(status).end(),
			);
			expect((await call("a")).status).toBe(404);
			expect((await summary()).problem).toContain(`status ${status}`);
		},
	);

	it.each<[name: string, listener: RequestListener, problem: string]>([
		["refuses the token", failingSaves(401), "status 401"],
		["hangs", failingSaves(503, 60_000), "saving an entry took more than"],
	])("turns off if a save %s", async (_name, listener, problem) => {
		const { seen, call, summary } = await setUp(listener);
		const put = await call("a", { method: "PUT", body: "entry" });
		expect(put.status).toBe(202);
		expect((await call("b")).status).toBe(404);
		expect(seen.length).toBe(1);
		expect((await summary()).problem).toContain(problem);
	});

	it("stops saving once failed saves took too long together", async () => {
		const { seen, call, summary } = await setUp(failingSaves(503, 250));
		const save = async (path: string) =>
			(await call(path, { method: "PUT", body: "entry" })).status;
		const started = Date.now();
		for (let entry = 0; entry < 20; entry++) {
			expect(await save(`a${entry}`)).toBe(202);
		}
		expect(Date.now() - started).toBeLessThan(1_500);
		expect(seen.length).toBe(3);
		expect((await call("b")).status).toBe(200);
		expect(await summary()).toEqual({
			...{ hits: 1, misses: 0, saved: 0, rejected: 0, tooLarge: 0 },
			notSaved: 20,
		});
	});

	it("stops the running saves together with the failed ones", async () => {
		const { call, summary } = await setUp((req, res) => {
			const wait = req.url!.includes("slow") ? 60_000 : 250;
			failingSaves(503, wait)(req, res);
		});
		const save = (path: string) => call(path, { method: "PUT", body: "entry" });
		await Promise.all(["slow", "a", "b", "c"].map(save));
		const { notSaved, problem } = await summary();
		expect([notSaved, problem]).toEqual([4, undefined]);
	});
});

describe("the limits of the build cache", () => {
	/** Starts one load, and says how it ended after the given time. */
	const load = async (ms: number, headersAtOnce: boolean) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const arrived = Promise.withResolvers<() => void>();
		const { call, summary } = await setUp((_, res) => {
			res.writeHead(200, { "x-artifact-tag": "signed" });
			if (headersAtOnce) {
				res.write("en");
			}
			arrived.resolve(() => res.end("try"));
		}, {});
		const response = call("a");
		const finish = await arrived.promise;
		if (headersAtOnce) {
			await response;
		}
		vi.advanceTimersByTime(ms);
		finish();
		await (await response).text().catch(() => undefined);
		return (await summary()).problem;
	};

	it("waits 10 seconds for the first byte", async () => {
		expect(await load(9_900, false)).toBeUndefined();
		expect(await load(10_100, false)).toContain("more than 10 seconds");
	});

	it("waits 20 seconds for a whole entry", async () => {
		expect(await load(19_900, true)).toBeUndefined();
		expect(await load(20_100, true)).toContain("more than 20 seconds");
	});
});

describe("large entries", () => {
	/** Keeps only what arrived completely, like the real server. */
	const setUpStore = async () => {
		const entries = new Map<string, number>();
		const received = { bytes: 0 };
		const guard = await setUp((req, res) => {
			let size = 0;
			req.on("data", (part: Buffer) => {
				size += part.length;
				received.bytes += part.length;
			});
			req.on("error", () => undefined);
			req.on("end", () => {
				entries.set(req.url!, size);
				res.writeHead(202).end("{}");
			});
		});
		return { ...guard, entries, received };
	};
	const inParts = (bytes: number) => {
		const part = Buffer.alloc(100_000);
		const parts = async function* () {
			for (let sent = 0; sent < bytes; sent += part.length) {
				yield part.subarray(0, bytes - sent);
				await new Promise((resolve) => setImmediate(resolve));
			}
		};
		return { body: ReadableStream.from(parts()), duplex: "half" };
	};

	it.each<[name: string, init: (bytes: number) => object]>([
		["with a content-length", (bytes) => ({ body: Buffer.alloc(bytes) })],
		["without a content-length", inParts],
	])("are not saved %s", async (name, init) => {
		const { seen, call, summary, entries, received } = await setUpStore();
		const save = async (path: string, bytes: number) =>
			(await call(path, { method: "PUT", ...init(bytes) })).status;
		expect(await save("large", MAX_ENTRY_BYTES + 1)).toBe(202);
		expect(await save("fits", MAX_ENTRY_BYTES)).toBe(202);
		expect([...entries]).toEqual([
			["/v8/artifacts/fits?slug=ploy", MAX_ENTRY_BYTES],
		]);
		const known = name.startsWith("with a ");
		expect(seen.length).toBe(known ? 1 : 2);
		expect(received.bytes).toBeLessThanOrEqual(
			MAX_ENTRY_BYTES * (known ? 1 : 2),
		);
		expect(await summary()).toEqual({
			...{ hits: 0, misses: 0, saved: 1, notSaved: 0, rejected: 0 },
			tooLarge: 1,
		});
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

	it("reports entries that are not on the server without a warning", async () => {
		const { written } = run("start", {
			...complete,
			TURBO_API: await listen(createServer(failingSaves(412))),
		});
		const api = /^TURBO_API=(\S+)$/m.exec(written)![1]!;
		await fetch(`${api}/v8/artifacts/a?slug=ploy`, {
			method: "PUT",
			body: "entry",
		});
		await fetch(`${api}/v8/artifacts/b?slug=ploy`, {
			method: "PUT",
			body: Buffer.alloc(MAX_ENTRY_BYTES + 1),
		});
		const { status, stdout } = run("report", { TURBO_API: api });
		expect(status).toBe(0);
		expect(stdout).toContain("0 saved, 1 not saved, 1 left out over 5 MB");
		expect(stdout).not.toContain("::warning");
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
