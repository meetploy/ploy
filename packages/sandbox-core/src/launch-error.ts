export interface SandboxLaunchContext {
	sandboxId: string;
	projectId: string;
	containerId: string | null;
	provider: string;
	phase: "creation" | "receipt" | "environment" | "readiness";
}

export class SandboxLaunchError extends Error {
	public readonly code = "sandbox_initialization_failed";
	public constructor(
		cause: unknown,
		public readonly context: SandboxLaunchContext,
	) {
		super(
			"Sandbox initialization incomplete; reconcile the same sandbox before retrying",
			{ cause },
		);
		this.name = "SandboxLaunchError";
	}
}
