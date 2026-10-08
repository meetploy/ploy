/**
 * Build the AI environment injected into a sandbox container so an agent
 * (Empryo / Claude Code style) uses the Ploy AI gateway as its model
 * provider. Shared by the control plane and the emulator so both inject the
 * same variables.
 */
export function buildAiEnv(
	aiUrl: string,
	aiToken?: string,
): Record<string, string> {
	// The SDKs append `/messages` (Anthropic) or `/chat/completions` (OpenAI) to
	// the base, so it must end in `/v1`. The resolved AI binding URL already
	// includes `/v1`; a bare proxy base (e.g. `.../ai`) does not — handle both.
	const base = aiUrl.replace(/\/$/, "");
	const v1Base = base.endsWith("/v1") ? base : `${base}/v1`;
	return {
		PLOY_AI_URL: aiUrl,
		ANTHROPIC_BASE_URL: v1Base,
		OPENAI_BASE_URL: v1Base,
		...(aiToken ? aiTokenEnv(aiToken) : {}),
	};
}

/** The credential half of buildAiEnv: every variable that carries the token. */
export function aiTokenEnv(aiToken: string): Record<string, string> {
	return {
		PLOY_AI_TOKEN: aiToken,
		ANTHROPIC_AUTH_TOKEN: aiToken,
		ANTHROPIC_API_KEY: aiToken,
		OPENAI_API_KEY: aiToken,
	};
}

/**
 * Rewrite a localhost/loopback host to host.docker.internal so a URL reachable
 * from the host is also reachable from inside a container (used in dev).
 */
export function reachableFromContainer(url: string): string {
	try {
		const parsed = new URL(url);
		if (
			parsed.hostname === "localhost" ||
			parsed.hostname === "127.0.0.1" ||
			parsed.hostname === "::1"
		) {
			parsed.hostname = "host.docker.internal";
			return parsed.toString();
		}
	} catch {
		// not a parseable URL — return as-is
	}
	return url;
}
