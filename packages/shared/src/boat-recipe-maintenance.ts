import type { GuestReportedSetupDiagnostic } from "./native-setup-diagnostics.js";

export const BOAT_RECIPE_MAINTENANCE_ACTIONS = [
	"artifact-upload",
	"setup-start",
	"setup-observe",
] as const;
export type BoatRecipeMaintenanceAction =
	(typeof BOAT_RECIPE_MAINTENANCE_ACTIONS)[number];
export interface BoatRecipeMaintenancePins {
	expectedPhase: "setup";
	expectedSourceDigest: string;
	expectedRecipeHash: string;
	expectedSandboxId: string;
	/** Exact DB-rendered expiry; never synthesized from the local clock. */
	expectedExpiresAt: string;
	/** Opaque version from the authoritative operation row (v1:PGxmin). */
	expectedCasToken: string;
}
export interface BoatRecipeMaintenanceRequest
	extends BoatRecipeMaintenancePins {
	organizationId: string;
	confirmation: string;
}
export interface BoatRecipeMaintenanceIntent {
	version: 1;
	id: string;
	action: "artifact-upload" | "setup-start";
	status: "intent" | "partial" | "unknown" | "complete";
	acknowledgedArtifacts: string[];
	gateReleased: boolean;
}
export interface BoatRecipeSetupObservation {
	providerState:
		| "ready"
		| "running"
		| "idle"
		| "pending"
		| "unavailable"
		| "unknown";
	setupStatus: "pending" | "running" | "done" | "failed" | "unknown";
	holdsCreatorLogins: boolean | "unknown";
	exitCode: null;
	guestReported: GuestReportedSetupDiagnostic | null;
}
export interface BoatRecipeMaintenanceView {
	version: 1;
	action: BoatRecipeMaintenanceAction | "view";
	operationId: string;
	recipeHash: string;
	sourceDigest: string;
	sandboxId: string;
	expiresAt: string;
	casToken: string;
	artifactsStaged: boolean;
	setupGateReleased: boolean;
	intent: BoatRecipeMaintenanceIntent | null;
	observation: BoatRecipeSetupObservation | null;
	status: "ready" | "complete" | "partial" | "unknown" | "waiting";
}

/** One strict bounded internal/public DTO. No artifact bytes, paths, provider selectors or callbacks. */
export function parseBoatRecipeMaintenanceRequest(
	value: unknown,
	action: BoatRecipeMaintenanceAction,
	privateScope = false,
): BoatRecipeMaintenanceRequest & {
	projectId?: string;
	releaseSetupGate?: true;
} {
	if (!BOAT_RECIPE_MAINTENANCE_ACTIONS.includes(action)) {
		throw new Error("boat_recipe_maintenance_invalid");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("boat_recipe_maintenance_invalid");
	}
	const input = value as Record<string, unknown>;
	const keys = [
		"organizationId",
		"confirmation",
		"expectedPhase",
		"expectedSourceDigest",
		"expectedRecipeHash",
		"expectedSandboxId",
		"expectedExpiresAt",
		"expectedCasToken",
		...(privateScope ? ["projectId"] : []),
		...(action === "setup-start" ? ["releaseSetupGate"] : []),
	];
	if (
		Object.keys(input).length !== keys.length ||
		Object.keys(input).some((key) => !keys.includes(key)) ||
		!keys.every((key) => Object.hasOwn(input, key)) ||
		![
			"organizationId",
			"confirmation",
			...(privateScope ? ["projectId"] : []),
		].every(
			(key) =>
				typeof input[key] === "string" &&
				/^[A-Za-z0-9_-]{1,128}$/.test(input[key]),
		) ||
		input.expectedPhase !== "setup" ||
		!["expectedSourceDigest", "expectedRecipeHash"].every(
			(key) =>
				typeof input[key] === "string" &&
				/^sha256:[a-f0-9]{64}$/.test(input[key]),
		) ||
		typeof input.expectedSandboxId !== "string" ||
		!/^bx_[A-Za-z0-9_-]{1,125}$/.test(input.expectedSandboxId) ||
		typeof input.expectedExpiresAt !== "string" ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(
			input.expectedExpiresAt,
		) ||
		!Number.isFinite(Date.parse(input.expectedExpiresAt)) ||
		typeof input.expectedCasToken !== "string" ||
		!/^v1:[0-9]{1,10}$/.test(input.expectedCasToken) ||
		(action === "setup-start" && input.releaseSetupGate !== true)
	) {
		throw new Error("boat_recipe_maintenance_invalid");
	}
	return input as unknown as BoatRecipeMaintenanceRequest & {
		projectId?: string;
		releaseSetupGate?: true;
	};
}
