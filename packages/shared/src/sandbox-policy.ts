export type SandboxCapabilityProfile = "isolated" | "task-supervisor";

export const TASK_SUPERVISOR_CAPABILITIES = [
	"CHOWN",
	"SETUID",
	"SETGID",
	"KILL",
	"DAC_OVERRIDE",
] as const;

export function isPinnedSandboxImage(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[a-z0-9][a-z0-9._:/-]{0,447}@sha256:[a-f0-9]{64}$/.test(value)
	);
}

export function sandboxCapabilities(
	profile: SandboxCapabilityProfile = "isolated",
): readonly string[] {
	if (profile === "isolated") {
		return [];
	}
	if (profile === "task-supervisor") {
		return TASK_SUPERVISOR_CAPABILITIES;
	}
	throw new Error("Unsupported sandbox capability profile");
}

export interface SandboxCreationBinding {
	snapshotId: string | null;
	profile: SandboxCapabilityProfile | null;
}

export interface SandboxCreationAttempt {
	version: 1;
	key: string;
	requestHash: string;
	createdAt: number;
	provider: string;
	binding: SandboxCreationBinding;
	policyKey: string | null;
	allocatedHandle: string | null;
}
