import { resolveProjectEnvVars } from "@meetploy/tools/cli";

import type { PloyConfig } from "./ploy-config.js";

/**
 * Resolves env vars for the emulator.
 * Loads the project's dotenv files, then resolves config env entries against
 * those values and process.env.
 */
export function resolveEnvVars(
	projectDir: string,
	config: PloyConfig,
): Record<string, string> {
	return resolveProjectEnvVars(projectDir, config);
}
