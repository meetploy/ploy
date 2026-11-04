export function buildPloyDeployPrompt(
	projectId: string,
	defaultBranch: string,
): string {
	const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
	return [
		"Deploy this local project to my existing private Ploy Git project. Do not create or connect a GitHub account or repository.",
		"Check the project and configure ploy.yaml if needed. Keep the repository and project private; never commit secrets or .env files. Ask me to sign in with `npx @meetploy/cli login` if authentication is needed.",
		"Review the changes with me before committing. Then deploy the approved commit with:",
		`npx @meetploy/cli push HEAD --project ${quote(projectId)} --remote-branch ${quote(defaultBranch)}`,
		"Report the deployment status and URL. Private source code does not make the deployed website private; ask me about access protection before publishing sensitive content.",
	].join("\n\n");
}
