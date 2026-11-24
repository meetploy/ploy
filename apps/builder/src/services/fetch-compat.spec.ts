import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
	findRedirectErrorInits,
	formatRedirectErrorWarning,
	scanWorkerBundleForRedirectError,
} from "./fetch-compat.js";

describe("findRedirectErrorInits", () => {
	test("finds a minified fetch init", () => {
		const source =
			'async function p(u,m){const r=await fetch(u+"?wait=true",{method:"POST",headers:{"content-type":"application/json"},redirect:"error",body:JSON.stringify(m)});return r.ok}';
		const matches = findRedirectErrorInits(source);
		expect(matches).toHaveLength(1);
		expect(matches[0].snippet).toContain('redirect:"error"');
	});

	test("finds unminified inits with any quote style", () => {
		const source = [
			`fetch(a, { redirect: "error" });`,
			`new Request(b, { redirect: 'error' });`,
			"fetch(c, { redirect : `error` });",
		].join("\n");
		expect(findRedirectErrorInits(source)).toHaveLength(3);
	});

	test("ignores supported values and unrelated keys", () => {
		const source = [
			`fetch(a, { redirect: "manual" });`,
			`fetch(b, { redirect: "follow" });`,
			`const x = { onRedirect: "error" };`,
			`const y = { redirectError: "error" };`,
		].join("\n");
		expect(findRedirectErrorInits(source)).toEqual([]);
	});

	test("ignores undici's internal request records", () => {
		// Shape of undici's WebSocket handshake, as bundled by Next.js servers.
		const source =
			'function e(a,b,c){a.protocol=a.protocol==="ws:"?"http:":"https:";let g=o({urlList:[a],client:c,serviceWorkers:"none",referrer:"no-referrer",mode:"websocket",credentials:"include",cache:"no-store",redirect:"error",useURLCredentials:!0});return g}';
		expect(findRedirectErrorInits(source)).toEqual([]);
	});

	test("still reports an init that follows an internal request record", () => {
		const source =
			'let g=o({urlList:[a],redirect:"error"});await fetch(u,{redirect:"error"});';
		expect(findRedirectErrorInits(source)).toHaveLength(1);
	});
});

describe("scanWorkerBundleForRedirectError", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "fetch-compat-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	test("reports worker files and skips static assets", async () => {
		await mkdir(join(dir, "server", "chunks"), { recursive: true });
		await mkdir(join(dir, "client", "assets"), { recursive: true });
		await writeFile(
			join(dir, "index.js"),
			'export default{fetch(r){return fetch(r,{redirect:"error"})}}',
		);
		await writeFile(
			join(dir, "server", "chunks", "a.mjs"),
			'fetch(a,{redirect:"error"});fetch(b,{redirect:"error"});',
		);
		await writeFile(
			join(dir, "server", "ok.js"),
			'fetch(a,{redirect:"manual"})',
		);
		await writeFile(
			join(dir, "client", "assets", "app.js"),
			'fetch("/api",{redirect:"error"})',
		);
		await writeFile(join(dir, "notes.txt"), 'redirect: "error"');

		const findings = await scanWorkerBundleForRedirectError(dir, [
			join(dir, "client"),
			undefined,
		]);

		expect(
			findings
				.map(({ file, count }) => ({ file, count }))
				.sort((a, b) => a.file.localeCompare(b.file)),
		).toEqual([
			{ file: "index.js", count: 1 },
			{ file: join("server", "chunks", "a.mjs"), count: 2 },
		]);
	});

	test("returns nothing for a clean bundle", async () => {
		await writeFile(join(dir, "index.js"), "export default{}");
		expect(await scanWorkerBundleForRedirectError(dir)).toEqual([]);
	});
});

describe("formatRedirectErrorWarning", () => {
	test("names the files, the runtime error and the fix", () => {
		const message = formatRedirectErrorWarning([
			{ file: "index.js", count: 2, snippet: '{redirect:"error"}' },
		]);
		expect(message).toContain("2 times");
		expect(message).toContain("index.js (2x)");
		expect(message).toContain("TypeError: Invalid redirect value");
		expect(message).toContain('redirect: "manual"');
		expect(message).toContain(
			"https://docs.meetploy.com/workers/runtime-differences",
		);
	});

	test("caps the list of files", () => {
		const findings = Array.from({ length: 7 }, (_, i) => ({
			file: `chunk-${String(i)}.js`,
			count: 1,
			snippet: "",
		}));
		const message = formatRedirectErrorWarning(findings);
		expect(message).toContain("chunk-4.js");
		expect(message).not.toContain("chunk-5.js");
		expect(message).toContain("and 2 more files");
	});
});
