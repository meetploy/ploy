import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { resolvePrerenderCacheLayout } from "./next-prerender-layout.js";

import type { PrerenderCacheLayout } from "./next-prerender-layout.js";

interface PrerenderManifest {
	routes: Record<string, { initialRevalidateSeconds: number | false }>;
}

interface RouteMeta {
	status?: number;
	headers?: Record<string, string>;
	routeCache?: { key: string; isFallback?: boolean };
}

export async function populateImmutableImageCache(
	workingDir: string,
): Promise<number> {
	const nextDir = join(workingDir, ".next");
	const manifest = JSON.parse(
		await readFile(join(nextDir, "prerender-manifest.json"), "utf8"),
	) as PrerenderManifest;

	const appRoot = join(nextDir, "server/app");
	let copied = 0;

	async function visit(dir: string): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				await visit(path);
				continue;
			}
			if (!entry.isFile() || !entry.name.endsWith(".meta")) {
				continue;
			}
			const route = `/${relative(appRoot, path).split(sep).join("/").slice(0, -5)}`;
			if (manifest.routes[route]?.initialRevalidateSeconds !== false) {
				continue;
			}
			const meta = JSON.parse(await readFile(path, "utf8")) as RouteMeta;
			const headers = Object.fromEntries(
				Object.entries(meta.headers ?? {}).map(([name, value]) => [
					name.toLowerCase(),
					value,
				]),
			);
			const personalized =
				"set-cookie" in headers ||
				"www-authenticate" in headers ||
				/(?:^|,)\s*(?:private|no-store)\b/i.test(
					headers["cache-control"] ?? "",
				) ||
				/(?:^|,)\s*(?:cookie|authorization|\*)\s*(?:,|$)/i.test(
					headers.vary ?? "",
				);
			if (
				!headers["content-type"]?.startsWith("image/") ||
				personalized ||
				(meta.status !== undefined && meta.status !== 200) ||
				meta.routeCache?.isFallback
			) {
				continue;
			}
			const layout = await resolvePrerenderCacheLayout(workingDir);
			const buildId = await prerenderCacheNamespace(nextDir, layout);
			const cacheRoot = resolve(workingDir, ".open-next/cache", buildId);
			const assetsRoot = resolve(
				workingDir,
				".open-next/assets/cdn-cgi/_next_cache",
				buildId,
			);
			const key = (
				(layout.scopedKeys ? meta.routeCache?.key : undefined) ?? route
			).replace(/^\/+/, "");
			const source = resolve(cacheRoot, `${key}.cache`);
			const segments = key.split("/").map((part) => decodeURIComponent(part));
			if (
				!source.startsWith(`${cacheRoot}${sep}`) ||
				segments.some((part) => part === ".." || /[/\\]/.test(part))
			) {
				throw new Error(`Invalid prerender cache key: ${key}`);
			}
			const cached = JSON.parse(await readFile(source, "utf8")) as {
				type: string;
			};
			if (cached.type !== "route") {
				continue;
			}
			const target = join(assetsRoot, relative(cacheRoot, source));
			await mkdir(dirname(target), { recursive: true });
			await copyFile(source, target);
			copied++;
		}
	}

	// Do not publish the adapter's whole cache: it also contains private fetch data.
	try {
		await visit(appRoot);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
		// Pages Router-only builds have no app directory.
		if ((error as NodeJS.ErrnoException).path !== appRoot) {
			throw error;
		}
	}
	return copied;
}
async function prerenderCacheNamespace(
	nextDir: string,
	layout: PrerenderCacheLayout,
): Promise<string> {
	const serverFiles: unknown = JSON.parse(
		await readFile(join(nextDir, "required-server-files.json"), "utf8"),
	);
	if (
		!serverFiles ||
		typeof serverFiles !== "object" ||
		!("config" in serverFiles) ||
		!serverFiles.config ||
		typeof serverFiles.config !== "object" ||
		Array.isArray(serverFiles.config)
	) {
		throw new Error("Invalid resolved Next.js configuration");
	}
	const deploymentId =
		"deploymentId" in serverFiles.config
			? serverFiles.config.deploymentId
			: undefined;
	// Match the selected compiler and runtime provider, including the legacy BUILD_ID contract.
	const namespace =
		(layout.deploymentNamespace ? deploymentId : undefined) ??
		(await readFile(join(nextDir, "BUILD_ID"), "utf8")).trim();
	if (
		typeof namespace !== "string" ||
		!/^[A-Za-z0-9._~!$&'()*+,;=:@-]+$/.test(namespace) ||
		namespace === "." ||
		namespace === ".."
	) {
		throw new Error("Invalid prerender cache namespace");
	}
	return namespace;
}
