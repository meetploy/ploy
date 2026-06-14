/**
 * Build the AI environment injected into a sandbox container so an agent
 * (soulforge / claude-code style) uses the Ploy AI gateway as its model
 * provider. Shared by the control plane and the emulator so both inject the
 * same variables.
 */
export function buildAiEnv(
	aiUrl: string,
	aiToken?: string,
): Record<string, string> {
	const base = aiUrl.replace(/\/$/, "");
	const env: Record<string, string> = {
		PLOY_AI_URL: aiUrl,
		// Anthropic Messages API (soulforge / claude-code). The SDK appends
		// `/messages` to the base, so the base must end in `/v1`.
		ANTHROPIC_BASE_URL: `${base}/v1`,
		// OpenAI-compatible fallback (the gateway natively speaks this).
		OPENAI_BASE_URL: `${base}/v1`,
	};
	if (aiToken) {
		env.PLOY_AI_TOKEN = aiToken;
		env.ANTHROPIC_AUTH_TOKEN = aiToken;
		env.ANTHROPIC_API_KEY = aiToken;
		env.OPENAI_API_KEY = aiToken;
	}
	return env;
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
