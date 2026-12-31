/**
 * Conditions an operator can put on a sandbox call. Each is sent to a path of
 * its own, so a sandbox service from before it answers 404 and does nothing,
 * instead of ignoring the condition.
 */
export const SANDBOX_GUARDS = [
	"expected-revision",
	"require-running",
	"resume-only",
	"confirm-erasure",
] as const;

export type SandboxGuard = (typeof SANDBOX_GUARDS)[number];
