import { db, sql } from "@meetploy/db";
import {
	isNativeBoatPolicyTtl,
	isSandboxMachineType,
	NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS,
} from "@meetploy/shared";

import { boatRecipeProvenance } from "./boat-recipe.js";
import { SandboxProjectPolicyError } from "./project-policy.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type { tables } from "@meetploy/db";
import type { SandboxRecord } from "@meetploy/sandbox-core";
import type { SandboxLaunchOptions, SandboxScope } from "@meetploy/shared";

type NativePolicy = typeof tables.sandboxProjectPolicy.$inferSelect;
type AllocatedSandbox = SandboxRecord & { containerId: string };

const IMAGE_PREFIX = "boat-template:";

/**
 * `small` is what a launch gets that asks for no size, not the size of this
 * machine. That stays out of the key: a sandbox must remain usable whatever
 * size a call names, also after a rollback to a Ploy that knows only `small`.
 */
function nativePolicyKey(
	projectId: string,
	revision: number,
	approvedTtlSeconds: number,
): string {
	return `db:${projectId}:${revision}:boat:small:${approvedTtlSeconds}`;
}

/** Whether `key` is, character for character, one an earlier revision gave out. */
function isEarlierPolicyKey(
	key: string,
	projectId: string,
	presentRevision: number,
): boolean {
	const [ttl, , , revision] = key.split(":").reverse().map(Number);
	return (
		Number.isSafeInteger(revision) &&
		revision >= 1 &&
		revision < presentRevision &&
		isNativeBoatPolicyTtl(ttl) &&
		key === nativePolicyKey(projectId, revision, ttl)
	);
}

/**
 * Whether this machine was made under an earlier native generation of the
 * project. The key must name the project and an earlier revision, the receipt of
 * the machine's own creation must carry the same key and snapshot, and the
 * snapshot must come from a completed recipe operation of the project. Ploy
 * keeps those operations as long as the project, also when the template is
 * deleted at the provider.
 */
async function isEarlierGeneration(
	scope: SandboxScope,
	existing: AllocatedSandbox,
	presentRevision: number,
	database: Pick<typeof db, "query">,
): Promise<boolean> {
	const { launchPolicyKey: key, creationAttempt: receipt, image } = existing;
	const snapshotId = image.slice(IMAGE_PREFIX.length);
	if (
		existing.organizationId !== scope.organizationId ||
		existing.projectId !== scope.projectId ||
		// Protection of a lease is proven for the present image only.
		existing.protectedLease ||
		!key ||
		!isEarlierPolicyKey(key, scope.projectId, presentRevision) ||
		!snapshotId ||
		image !== `${IMAGE_PREFIX}${snapshotId}` ||
		receipt?.provider !== "boat" ||
		receipt.allocatedHandle !== existing.containerId ||
		receipt.policyKey !== key ||
		receipt.binding.snapshotId !== snapshotId
	) {
		return false;
	}
	const operation = await database.query.sandboxRecipeOperation.findFirst({
		where: {
			organizationId: scope.organizationId,
			projectId: scope.projectId,
			phase: "ready",
			RAW: (table) => sql`${table.state}->>'snapshotId' = ${snapshotId}`,
		},
		columns: { id: true },
	});
	return operation !== undefined;
}

function isAllocated(
	existing: SandboxRecord | null,
): existing is AllocatedSandbox {
	return Boolean(existing?.containerId) && existing?.status !== "destroyed";
}

/** A policy can select only a completed platform operation, never a caller-asserted snapshot. */
export async function resolveNativeProjectLaunch(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
	existing: SandboxRecord | null,
	provider: string,
	stored: NativePolicy,
	database: Pick<typeof db, "query"> = db,
): Promise<SandboxLaunchOptions> {
	const deny = (message: string): never => {
		throw new SandboxProjectPolicyError(message);
	};
	if (
		stored.disabledAt ||
		stored.organizationId !== scope.organizationId ||
		stored.projectId !== scope.projectId
	) {
		deny(
			"Native sandbox policy is disabled or its organization ownership changed",
		);
	}
	if (
		provider !== "boat" ||
		stored.provider !== "boat" ||
		stored.sourceKind !== "boat-setup" ||
		stored.image !== null ||
		!stored.templateName ||
		!stored.templateSnapshotId
	) {
		deny(
			"Native Boat recipe cannot run on this provider or has invalid source provenance",
		);
	}
	if (
		stored.capabilityProfile !== "isolated" ||
		(launch?.capabilityProfile && launch.capabilityProfile !== "isolated")
	) {
		deny(
			"Boat task-supervisor isolation requires actual remote verification and is not enabled",
		);
	}
	const approved = stored.provenance?.executionLimits;
	const executionLimits =
		approved && typeof approved === "object" && !Array.isArray(approved)
			? (approved as Record<string, unknown>)
			: {};
	if (
		executionLimits.machineType !== "small" ||
		!isNativeBoatPolicyTtl(executionLimits.ttlSeconds)
	) {
		deny(
			"Native sandbox policy execution limits are missing or invalid; explicitly reactivate its approved bounded recipe",
		);
	}
	const approvedTtlSeconds = executionLimits.ttlSeconds as number;
	if (
		(launch?.machineType !== undefined &&
			!isSandboxMachineType(launch.machineType)) ||
		(launch?.ttlSeconds !== undefined &&
			(!Number.isInteger(launch.ttlSeconds) ||
				launch.ttlSeconds < 1 ||
				launch.ttlSeconds > approvedTtlSeconds))
	) {
		deny(
			"Requested sandbox execution limits exceed or conflict with the approved native recipe",
		);
	}
	const operationId = stored.provenance?.operationId;
	if (typeof operationId !== "string") {
		deny("Native sandbox policy has no platform-owned recipe operation");
	}
	const operation = await database.query.sandboxRecipeOperation.findFirst({
		where: {
			id: operationId as string,
			organizationId: scope.organizationId,
			projectId: scope.projectId,
			phase: "ready",
		},
	});
	if (!operation) {
		deny("Native sandbox recipe operation is missing or not ready");
	}
	const provenance = boatRecipeProvenance(
		operation!.recipe as unknown as BoatSetupRecipe,
		operation!.state as unknown as BoatRecipeState,
	);
	if (
		provenance.organizationId !== scope.organizationId ||
		provenance.projectId !== scope.projectId ||
		provenance.operationId !== operation!.id ||
		provenance.templateName !== stored.templateName ||
		provenance.templateSnapshotId !== stored.templateSnapshotId ||
		provenance.recipeHash !== stored.provenance?.recipeHash ||
		provenance.sourceDigest !== stored.provenance?.sourceDigest
	) {
		deny(
			"Native sandbox policy does not match the completed snapshot provenance",
		);
	}
	const presentImage = `${IMAGE_PREFIX}${stored.templateSnapshotId}`;
	const presentKey = nativePolicyKey(
		scope.projectId,
		stored.revision,
		approvedTtlSeconds,
	);
	const earlier =
		isAllocated(existing) &&
		(existing.launchPolicyKey !== presentKey || existing.image !== presentImage)
			? existing
			: null;
	if (
		earlier &&
		!(await isEarlierGeneration(scope, earlier, stored.revision, database))
	) {
		deny(
			"Existing sandbox policy generation is incompatible; reconcile and use a new sandbox id",
		);
	}
	const image = earlier?.image ?? presentImage;
	if (
		(launch?.image && launch.image !== image) ||
		(launch?.template &&
			(earlier || launch.template !== stored.templateName)) ||
		(launch?.templateSnapshotId &&
			`${IMAGE_PREFIX}${launch.templateSnapshotId}` !== image) ||
		launch?.aiToken ||
		launch?.aiUrl
	) {
		deny("Requested sandbox options conflict with the approved native recipe");
	}
	const ttlSeconds = nativeLaunchTtlSeconds(
		launch?.ttlSeconds,
		approvedTtlSeconds,
	);
	if (earlier) {
		// It has its software and its size on its own disk. The template may be
		// gone by now, and without that disk there is nothing to go on with.
		return {
			...launch,
			image,
			template: undefined,
			templateSnapshotId: undefined,
			capabilityProfile: "isolated",
			ttlSeconds,
			launchPolicyKey: earlier.launchPolicyKey!,
			resumeOnly: true,
		};
	}
	return {
		...launch,
		image,
		template: stored.templateName!,
		templateSnapshotId: stored.templateSnapshotId!,
		capabilityProfile: "isolated",
		// An operator's resume keeps the size the machine has.
		machineType:
			launch?.machineType ?? (launch?.resumeOnly ? undefined : "small"),
		ttlSeconds,
		launchPolicyKey: presentKey,
	};
}
/**
 * Absolute TTL of one native launch, resume or wake. An explicit TTL was
 * already refused above the approved one, so it is honoured as is. Without
 * one the sandbox gets the native default, never the full approved TTL: an
 * owner raising the approved ceiling must not lengthen every wake that did
 * not ask for it (the record keeps no per-launch allocation to reuse).
 */
export function nativeLaunchTtlSeconds(
	requested: number | undefined,
	approvedTtlSeconds: number,
): number {
	return (
		requested ??
		Math.min(NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS, approvedTtlSeconds)
	);
}
