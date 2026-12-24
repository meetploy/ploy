/**
 * Whether an organization can lift a block itself: now (`available`), from
 * `availableAt` on (`waiting`), or only through Ploy's support.
 */
export interface BlockLift {
	status: "available" | "waiting" | "support";
	availableAt: Date | null;
}
