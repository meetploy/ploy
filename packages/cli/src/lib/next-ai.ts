/**
 * Prepares AI support for a Next.js project in `ploy dev`.
 *
 * Two things are needed for an AI app to behave the same locally as it does
 * deployed:
 *
 * 1. `PLOY_AI_URL` / `PLOY_AI_TOKEN` in the `next dev` process, which is what
 *    the deployment injects as worker bindings.
 * 2. Ploy's AI gateway registered as the AI SDK default provider, so bare model
 *    ids resolve through Ploy rather than the Vercel AI Gateway.
 *
 * `@meetploy/emulator` and `@meetploy/tools` are loaded on demand, matching the
 * rest of the dev command — they are heavy enough that pulling them into every
 * CLI invocation is noticeable.
 */
export async function setupNextJsAi(options: {
	projectDir: string;
	configPath?: string;
}): Promise<Record<string, string>> {
	const { projectDir, configPath } = options;

	const { describeAiSdkProviderResult, ensureAiSdkProvider, readPloyConfig } =
		await import("@meetploy/tools/cli");

	const config = await readPloyConfig(projectDir, configPath).catch(() => null);
	if (!config?.ai) {
		return {};
	}

	// Resolving the binding needs a logged-in CLI and a project that exists. The
	// error explains how to fix either, and is deliberately not swallowed:
	// `ai: true` means the project expects AI to work.
	const { resolveDevAiBindings } = await import("@meetploy/emulator");
	const envVars = await resolveDevAiBindings(projectDir, config);

	const providerResult = await ensureAiSdkProvider({ workingDir: projectDir });
	// eslint-disable-next-line no-console
	console.log(`  ${describeAiSdkProviderResult(providerResult)}`);

	return envVars;
}
