import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { serve } from "@hono/node-server";
import { Hono } from "hono";

import * as logger from "@/utils/logger.js";

import { getAssetContentType, serveStaticSite } from "@meetploy/shared";
import {
	isPrivateStaticEntry,
	validateStaticOutputPath,
	type PloyConfig,
} from "@meetploy/tools/cli";

import { isLoopbackHostname, localOnly } from "./local-only.js";

export interface StaticServer {
	port: number;
	close: () => Promise<void>;
}

function isPublicPath(path: string): boolean {
	return (
		!/[\\:\0]/.test(path) &&
		!path
			.split("/")
			.some(
				(part) =>
					part === ".." ||
					part.toLowerCase() === ".ploy" ||
					isPrivateStaticEntry(part),
			)
	);
}

// The build can replace the output directory while the preview is running.
// Check the entire path on every lookup, not just the final filename at startup.
async function inspectPath(path: string) {
	try {
		if ((await realpath(path)) !== path) {
			return null;
		}
		return await stat(path);
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(
				String(error.code),
			)
		) {
			return null;
		}
		throw error;
	}
}

async function readAsset(
	root: string,
	request: Request,
	path: string,
	status: number,
): Promise<Response | null> {
	if (!isPublicPath(path)) {
		return null;
	}
	const file = join(root, path);
	const info = await inspectPath(file);
	if (!info?.isFile()) {
		return null;
	}
	const body =
		request.method === "HEAD"
			? null
			: (Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>);
	return new Response(body, {
		status,
		headers: {
			"Content-Type": getAssetContentType(path),
			"Content-Length": String(info.size),
		},
	});
}

export async function startStaticServer(
	appDir: string,
	config: PloyConfig,
	{ host, port }: { host: string; port: number },
): Promise<StaticServer> {
	const out = config.out ?? "out";
	validateStaticOutputPath(out);
	if (!isPublicPath(out)) {
		throw new Error("Static 'out' must not include a private directory.");
	}
	// appDir is anchored at the canonical checkout. Do not follow a base
	// directory that was replaced with a link after configuration was read.
	const root = join(appDir, out);
	if (!(await inspectPath(root))?.isDirectory()) {
		logger.warn(
			`Static output directory '${out}' unavailable. Run your build or check 'out' in ploy.yaml.`,
		);
	}

	const app = new Hono();
	app.use("*", localOnly({ allowRemote: !isLoopbackHostname(host) }));
	app.all("*", async (c) => {
		const request = c.req.raw;
		let path: string;
		try {
			path = decodeURIComponent(new URL(request.url).pathname);
		} catch {
			return c.text("Invalid path", 400);
		}
		if (!isPublicPath(path)) {
			return await c.notFound();
		}
		const response = await serveStaticSite(
			request,
			path,
			{
				notFoundHandling: config.assets?.not_found_handling,
				headers: config.assets?.headers,
				redirects: config.assets?.redirects,
			},
			(file, status) => readAsset(root, request, file, status),
		);
		if (response.status === 404 && !(await inspectPath(root))?.isDirectory()) {
			return c.text(
				"Static output unavailable. Run your build or check 'out' in ploy.yaml.",
				503,
			);
		}
		if (!response.headers.has("Cache-Control")) {
			response.headers.set("Cache-Control", "no-store");
		}
		return response;
	});

	return await new Promise((resolve, reject) => {
		const server = serve({ fetch: app.fetch, hostname: host, port }, (info) => {
			const hostname = host.includes(":") ? `[${host}]` : host;
			logger.success(`Static site at http://${hostname}:${String(info.port)}`);
			resolve({
				port: info.port,
				close: () =>
					new Promise<void>((done) => {
						server.close(() => done());
					}),
			});
		});
		server.once("error", reject);
	});
}
