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
): Promise<FrameworkAssetConfig> {
	// Let the framework decide when to call ASSETS unless explicitly overridden.
	const assets: FrameworkAssetConfig = {
		binding: "ASSETS",
		runWorkerFirst: config?.assets?.run_worker_first ?? true,
		htmlHandling: "none",
	};
	await writeFile(
		join(outputDir, "ploy-manifest.json"),
		JSON.stringify({ version: 1, mainModule, assets }, null, "\t"),
		"utf-8",
	);
	return assets;
}
