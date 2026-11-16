import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFsRoutes } from "@/services/fs-service.js";
import { openDatabase, type SqliteDatabase } from "@/utils/sqlite-db.js";

import { initializeFileStorage } from "@meetploy/shared";

import type {
	FileStorageBinding,
	FileStorageObjectBody,
} from "@meetploy/types";

const SCHEMA = `CREATE TABLE fs_entries (
  fs_name TEXT NOT NULL,
  key TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER DEFAULT (strftime('%s', 'now')),
  etag TEXT,
  cache_control TEXT,
  content_disposition TEXT,
  custom_metadata TEXT,
  PRIMARY KEY (fs_name, key)
)`;

describe("emulator file storage", () => {
	let dataDir: string;
	let db: SqliteDatabase;
	let app: Hono;
	let fs: FileStorageBinding;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "ploy-fs-"));
		db = openDatabase(":memory:");
		db.exec(SCHEMA);
		const routes = createFsRoutes(db, dataDir, new Map([["uploads", 64]]));
		app = new Hono();
		app.all("/fs/:fsName/*", routes.bindingHandler);
		app.all("/_ploy/fs/*", routes.signedHandler);
		fs = initializeFileStorage(
			{ fetch: async (input, init) => await app.request(input, init) },
			"http://emulator/fs/uploads/",
		) as FileStorageBinding;
	});

	afterEach(() => {
		db.close();
		rmSync(dataDir, { recursive: true, force: true });
	});

	it("stores binary files byte for byte", async () => {
		const bytes = new Uint8Array([0, 255, 137, 80, 78, 71, 13, 10]);
		await fs.put("img/logo.png", bytes, { contentType: "image/png" });

		const object = (await fs.get("img/logo.png")) as FileStorageObjectBody;
		expect(object.contentType).toBe("image/png");
		expect(object.etag).toMatch(/^[0-9a-f]{32}$/);
		expect(new Uint8Array(await object.arrayBuffer())).toEqual(bytes);

		const part = (await fs.get("img/logo.png", {
			range: { suffix: 2 },
		})) as FileStorageObjectBody;
		expect(new Uint8Array(await part.arrayBuffer())).toEqual(
			new Uint8Array([13, 10]),
		);
	});

	it("enforces the configured object size", async () => {
		await expect(fs.put("big", "x".repeat(65))).rejects.toThrow(/status 413/);
		await expect(
			fs.put("big", new Response("x".repeat(65)).body),
		).rejects.toThrow(/status 413/);
		expect(await fs.head("big")).toBeNull();
	});

	it("lists folders with a delimiter and pages past them", async () => {
		for (const key of ["a.txt", "dir/1", "dir/2", "z.txt"]) {
			await fs.put(key, key);
		}
		const first = await fs.list({ delimiter: "/", limit: 2 });
		expect(first.objects.map((object) => object.key)).toEqual(["a.txt"]);
		expect(first.delimitedPrefixes).toEqual(["dir/"]);
		expect(first.truncated).toBe(true);

		const second = await fs.list({
			delimiter: "/",
			limit: 2,
			cursor: first.cursor,
		});
		expect(second.objects.map((object) => object.key)).toEqual(["z.txt"]);
		expect(second.truncated).toBe(false);
	});

	it("reads files written before binary support", async () => {
		db.prepare(
			`INSERT INTO fs_entries (fs_name, key, content_type, size, created_at) VALUES (?, ?, ?, ?, ?)`,
		).run("uploads", "old.txt", "text/plain", 5, 1);
		mkdirSync(join(dataDir, "fs", "uploads"), { recursive: true });
		writeFileSync(
			join(dataDir, "fs", "uploads", encodeURIComponent("old.txt")),
			"hello",
			"utf-8",
		);
		const object = (await fs.get("old.txt")) as FileStorageObjectBody;
		expect(await object.text()).toBe("hello");
		expect(object.etag).toBe("5d41402abc4b2a76b9719d911017c592");
	});

	it("serves signed downloads and uploads from the emulator origin", async () => {
		const upload = await fs.createSignedUrl("upload.bin", {
			method: "PUT",
			contentType: "application/octet-stream",
		});
		expect(upload.url).toMatch(
			/^http:\/\/emulator\/_ploy\/fs\/dev\/uploads\/upload\.bin\?/,
		);
		const put = await app.request(upload.url, {
			method: "PUT",
			headers: {
				"Content-Type": "application/octet-stream",
				"Content-Length": "3",
			},
			body: new Uint8Array([1, 2, 3]),
		});
		expect(put.status).toBe(200);

		const download = await fs.createSignedUrl("upload.bin");
		const response = await app.request(download.url);
		expect(response.status).toBe(200);
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(
			new Uint8Array([1, 2, 3]),
		);

		const forged = new URL(download.url);
		forged.pathname = forged.pathname.replace("upload.bin", "other.bin");
		expect((await app.request(forged.toString())).status).toBe(403);
	});
});
