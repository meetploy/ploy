import { loadDotEnvSync } from "@meetploy/tools/cli";

/**
 * Loads the env vars exposed to the worker as `env.vars.*` during local
 * development. Every entry of the project's `.env` file is exposed — env vars
 * are never declared in `ploy.yaml`, mirroring production where every variable
 * set in the project settings is injected.
 */
export function loadEnvVars(projectDir: string): Record<string, string> {
	return loadDotEnvSync(projectDir);
}
