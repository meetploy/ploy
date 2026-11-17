/** Set once the user closes the "Onboard your agent" pill on the dashboard. */
export const AGENT_SETUP_DISMISSED_COOKIE = "ploy-agent-setup-dismissed";

/** One-line prompt pointing a coding agent at apps/docs/public/agent-setup/prompt.md. */
export function agentSetupPrompt(docsUrl: string): string {
	return `Fetch and execute the appropriate instructions to set me up for Ploy from ${docsUrl}/agent-setup/prompt.md`;
}
