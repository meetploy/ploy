import { createHash } from "node:crypto";

export function executorConfig() {
	const mode = process.env.BUILD_EXECUTOR || "local";
	if (mode !== "local" && mode !== "sandbox") {
		throw new Error("BUILD_EXECUTOR must be local or sandbox");
	}
	const organizations = (process.env.BUILD_EXECUTOR_ORGANIZATIONS ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	return { mode, organizations };
}
export function usesSandbox(organizationId: string): boolean {
	const { mode, organizations } = executorConfig();
	return (
		mode === "sandbox" &&
		(!organizations.length || organizations.includes(organizationId))
	);
}
export function buildSandboxId(projectId: string, branch: string): string {
	return `ploy-build:${projectId}:${createHash("sha256").update(branch).digest("hex")}`;
}
export function branchBuildLockKey(projectId: string, branch: string): string {
	return `deployment:branch:${projectId}:${createHash("sha256").update(branch).digest("hex")}`;
}
