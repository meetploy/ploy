import { writeFile } from "fs/promises";
import { join } from "path";

import type { PloyConfig } from "./ploy-config.js";

export interface FrameworkAssetConfig {
	binding: string;
	runWorkerFirst: boolean | string[];
	htmlHandling: "none";
}

export async function writeFrameworkAssetManifest(
	outputDir: string,
	mainModule: string,
	config?: PloyConfig | null,
	options: { nextjsCache?: "isr" } = {},
): Promise<FrameworkAssetConfig> {
	// Let the framework decide when to call ASSETS unless explicitly overridden.
	const assets: FrameworkAssetConfig = {
		binding: "ASSETS",
		runWorkerFirst: config?.assets?.run_worker_first ?? true,
		htmlHandling: "none",
	};
	// The handler wires the Next.js ISR cache only for a manifest that says
	// so; every other build keeps the manifest it had before `isr` existed.
	const nextjs =
		options.nextjsCache === "isr" ? { nextjs: { cache: "isr" } } : {};
	await writeFile(
		join(outputDir, "ploy-manifest.json"),
		JSON.stringify({ version: 1, mainModule, assets, ...nextjs }, null, "\t"),
		"utf-8",
	);
	return assets;
}
