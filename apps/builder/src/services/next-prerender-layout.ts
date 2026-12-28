import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

interface AdapterPackage {
	name: string;
	version: string;
	bin?: Record<string, string>;
	dependencies?: Record<string, string>;
}

async function adapterPackage(workingDir: string) {
	const fromApp = createRequire(resolve(workingDir, "package.json"));
	const entry = await realpath(fromApp.resolve("@opennextjs/cloudflare"));
	const root = resolve(dirname(entry), "../..");
	const metadata = JSON.parse(
		await readFile(join(root, "package.json"), "utf8"),
	) as AdapterPackage;
	if (
		metadata.name !== "@opennextjs/cloudflare" ||
		metadata.bin?.["opennextjs-cloudflare"] !== "dist/cli/index.js"
	) {
		throw new Error("Unsupported OpenNext CLI layout");
	}
	return { entry, root, metadata, fromApp };
}

/** Execute the app-resolved package, never a package script or PATH/bin wrapper. */
export async function resolveOpenNextCli(workingDir: string): Promise<string> {
	return await realpath(
		join((await adapterPackage(workingDir)).root, "dist/cli/index.js"),
	);
}

export interface PrerenderCacheLayout {
	deploymentNamespace: boolean;
	scopedKeys: boolean;
}

export async function resolvePrerenderCacheLayout(
	workingDir: string,
): Promise<PrerenderCacheLayout> {
	const { entry, metadata, fromApp } = await adapterPackage(workingDir);
	const compiler = await realpath(
		createRequire(entry).resolve("@opennextjs/aws/build/createAssets.js"),
	);
	const compilerPackage = JSON.parse(
		await readFile(resolve(dirname(compiler), "../../package.json"), "utf8"),
	) as AdapterPackage;
	const pair = `${metadata.version}/${compilerPackage.version}`;
	if (
		compilerPackage.name !== "@opennextjs/aws" ||
		metadata.dependencies?.["@opennextjs/aws"] !== compilerPackage.version ||
		!["1.17.3/3.9.16", "1.20.10/4.1.9"].includes(pair)
	) {
		throw new Error(`Unsupported OpenNext prerender cache contract: ${pair}`);
	}
	const nextPackage = JSON.parse(
		await readFile(fromApp.resolve("next/package.json"), "utf8"),
	) as { version: string };
	if (!/^\d+\.\d+\.\d+$/.test(nextPackage.version)) {
		throw new Error("Unsupported Next.js prerender cache version");
	}
	const [major, minor, patch] = nextPackage.version.split(".").map(Number);
	// Audited AWS 4.1.9 useRouteCacheKeys gate, not a guessed adapter version range.
	const scopedKeys =
		(major === 15 && (minor > 5 || (minor === 5 && patch >= 27))) ||
		major > 16 ||
		(major === 16 && (minor > 3 || (minor === 3 && patch >= 8)));
	if (pair === "1.17.3/3.9.16" && scopedKeys) {
		throw new Error(
			"Unsupported legacy OpenNext adapter for scoped Next.js route cache keys",
		);
	}
	return { deploymentNamespace: pair === "1.20.10/4.1.9", scopedKeys };
}
