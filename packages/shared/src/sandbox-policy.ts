/**
 * Operator-selected capability profiles for policy-managed Docker sandboxes. Every
 * profile runs hardened: `--cap-drop ALL`, `no-new-privileges` and a pids limit.
 *
 * - `isolated`: no capabilities (default; the only profile Boat accepts).
 * - `minimal-supervisor`: CHOWN, SETUID, SETGID — the measured minimum for a root
 *   task supervisor that runs its agent as a separate unprivileged UID (Phantom).
 *   Production default for such task sandboxes.
 * - `task-supervisor`: legacy superset that also adds KILL and DAC_OVERRIDE. Kept
 *   for existing stored policies; prefer `minimal-supervisor`.
 */
export type SandboxCapabilityProfile =
	| "isolated"
	| "minimal-supervisor"
	| "task-supervisor";

export const SANDBOX_CAPABILITY_PROFILES: readonly SandboxCapabilityProfile[] =
	["isolated", "minimal-supervisor", "task-supervisor"];

export function isSandboxCapabilityProfile(
	value: unknown,
): value is SandboxCapabilityProfile {
	return (
		typeof value === "string" &&
		(SANDBOX_CAPABILITY_PROFILES as readonly string[]).includes(value)
	);
}

/** Approved TTL a native Boat recipe policy gets unless an org owner/admin changes it. */
export const NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS = 600;

/**
 * Hard ceiling for a project's approved native Boat TTL. It matches the
 * one-hour ceiling of private protected-file profiles, so an approved machine
 * lifetime never outlives the credentials a task can hold.
 */
export const NATIVE_BOAT_POLICY_MAX_TTL_SECONDS = 3600;

export function isNativeBoatPolicyTtl(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= NATIVE_BOAT_POLICY_MAX_TTL_SECONDS
	);
}

/** Pids cgroup limit for hardened Docker sandboxes without explicit resources. */
export const HARDENED_SANDBOX_PIDS_LIMIT = 512;

export const MINIMAL_SUPERVISOR_CAPABILITIES = [
	"CHOWN",
	"SETUID",
	"SETGID",
] as const;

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
	if (profile === "minimal-supervisor") {
		return MINIMAL_SUPERVISOR_CAPABILITIES;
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
	/** The provider machine carries the record's name from its creation on. */
	named?: true;
}
