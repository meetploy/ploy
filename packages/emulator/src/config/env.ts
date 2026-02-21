import {
	loadDotEnvSync,
	resolveEnvVars as sharedResolveEnvVars,
} from "@meetploy/tools/cli";

import type { PloyConfig } from "./ploy-config.js";

/**
 * Resolves env vars for the emulator.
 * Loads .env file from project directory, then resolves config env entries
 * against .env values and process.env.
 */
export function resolveEnvVars(
	projectDir: string,
	config: PloyConfig,
): Record<string, string> {
	if (!config.env) {
		return {};
	}

	const dotEnv = loadDotEnvSync(projectDir);
	return sharedResolveEnvVars(config.env, dotEnv, process.env);
}
