import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type Database from "better-sqlite3";
import type { Context } from "hono";

export function createFsHandlers(db: Database.Database, dataDir: string) {
	const fsBaseDir = join(dataDir, "fs");
	mkdirSync(fsBaseDir, { recursive: true });

	function getFsDir(fsName: string): string {
		const dir = join(fsBaseDir, fsName);
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	function encodedKeyPath(fsDir: string, key: string): string {
		return join(fsDir, encodeURIComponent(key));
	}

	const putHandler = async (c: Context) => {
		const body = await c.req.json();
		const { fsName, key, value, contentType } = body as {
			fsName: string;
			key: string;
			value: string;
			contentType: string;
		};

		const fsDir = getFsDir(fsName);
		const filePath = encodedKeyPath(fsDir, key);
		writeFileSync(filePath, value, "utf-8");

		const size = Buffer.byteLength(value, "utf-8");
		const now = Math.floor(Date.now() / 1000);

		db.prepare(
			`INSERT OR REPLACE INTO fs_entries (fs_name, key, content_type, size, created_at) VALUES (?, ?, ?, ?, ?)`,
		).run(fsName, key, contentType || "application/octet-stream", size, now);

		return c.json({ success: true });
	};

	const getHandler = async (c: Context) => {
		const body = await c.req.json();
		const { fsName, key } = body as { fsName: string; key: string };

		const row = db
			.prepare(
				`SELECT content_type, size FROM fs_entries WHERE fs_name = ? AND key = ?`,
			)
			.get(fsName, key) as { content_type: string; size: number } | undefined;

		if (!row) {
			return c.json({ found: false });
		}

		const fsDir = getFsDir(fsName);
		const filePath = encodedKeyPath(fsDir, key);

		if (!existsSync(filePath)) {
			// Metadata exists but file is missing, clean up
			db.prepare(`DELETE FROM fs_entries WHERE fs_name = ? AND key = ?`).run(
				fsName,
				key,
			);
			return c.json({ found: false });
		}

		const fileContent = readFileSync(filePath, "utf-8");

		return c.json({
			found: true,
			body: fileContent,
			contentType: row.content_type,
			size: row.size,
		});
	};

	const deleteHandler = async (c: Context) => {
		const body = await c.req.json();
		const { fsName, key } = body as { fsName: string; key: string };

		db.prepare(`DELETE FROM fs_entries WHERE fs_name = ? AND key = ?`).run(
			fsName,
			key,
		);

		const fsDir = getFsDir(fsName);
		const filePath = encodedKeyPath(fsDir, key);
		if (existsSync(filePath)) {
			unlinkSync(filePath);
		}

		return c.json({ success: true });
	};

	const listHandler = async (c: Context) => {
		const body = await c.req.json();
		const { fsName, prefix, limit } = body as {
			fsName: string;
			prefix?: string;
			limit?: number;
		};

		const effectiveLimit = limit ?? 1000;

		const keys = prefix
			? (db
					.prepare(
						`SELECT key, size, content_type FROM fs_entries WHERE fs_name = ? AND key LIKE ? ORDER BY key ASC LIMIT ?`,
					)
					.all(fsName, `${prefix}%`, effectiveLimit) as Array<{
					key: string;
					size: number;
					content_type: string;
				}>)
			: (db
					.prepare(
						`SELECT key, size, content_type FROM fs_entries WHERE fs_name = ? ORDER BY key ASC LIMIT ?`,
					)
					.all(fsName, effectiveLimit) as Array<{
					key: string;
					size: number;
					content_type: string;
				}>);

		return c.json({
			keys: keys.map((k) => ({
				key: k.key,
				size: k.size,
				contentType: k.content_type,
			})),
		});
	};

	return {
		putHandler,
		getHandler,
		deleteHandler,
		listHandler,
	};
}
