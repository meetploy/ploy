import {
	BUILD_SANDBOX_PREFIX,
	isPinnedSandboxImage,
	isSandboxCapabilityProfile,
} from "@meetploy/shared";

import type { SandboxRecord } from "@meetploy/sandbox-core";
import type {
	SandboxLaunchOptions,
	SandboxScope,
	SandboxCapabilityProfile,
} from "@meetploy/shared";

export interface ProjectPolicy {
	organizationId: string;
	image: string;
	capabilityProfile?: SandboxCapabilityProfile;
	revision?: number;
	disabledAt?: Date | null;
}

export class SandboxProjectPolicyError extends Error {
	public readonly code = "sandbox_project_policy";
}

function configuredPolicies(
	value: string | undefined,
): Map<string, ProjectPolicy> {
	const policies = new Map<string, ProjectPolicy>();
	if (!value) {
		return policies;
	}
	if (value.length > 65536) {
		throw new SandboxProjectPolicyError(
			"Sandbox project policies exceed the configuration limit",
		);
	}
	const parsed: unknown = JSON.parse(value);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new SandboxProjectPolicyError(
			"Invalid sandbox project policy configuration",
		);
	}
	const entries = Object.entries(parsed);
	if (entries.length > 100) {
		throw new SandboxProjectPolicyError("Too many sandbox project policies");
	}
	for (const [projectId, entry] of entries) {
		if (
			!projectId ||
			projectId.length > 256 ||
			!entry ||
			typeof entry !== "object" ||
			Array.isArray(entry)
		) {
			throw new SandboxProjectPolicyError("Invalid sandbox project policy");
		}
		const policy = entry as Record<string, unknown>;
		if (
			Object.keys(policy).some(
				(key) =>
					!["organizationId", "image", "capabilityProfile"].includes(key),
			) ||
			typeof policy.organizationId !== "string" ||
			!policy.organizationId ||
			policy.organizationId.length > 256 ||
			!isPinnedSandboxImage(policy.image) ||
			(policy.capabilityProfile !== undefined &&
				!isSandboxCapabilityProfile(policy.capabilityProfile))
		) {
			throw new SandboxProjectPolicyError(
				"Sandbox project policies require an organization and digest-pinned Docker image",
			);
		}
		policies.set(projectId, {
			organizationId: policy.organizationId,
			image: policy.image,
			...(policy.capabilityProfile
				? {
						capabilityProfile:
							policy.capabilityProfile as SandboxCapabilityProfile,
					}
				: {}),
		});
	}
	return policies;
}

export function projectSandboxPolicy(
	scope: Pick<SandboxScope, "organizationId" | "projectId">,
	value = process.env.SANDBOX_PROJECT_POLICIES,
): ProjectPolicy | undefined {
	const policy = configuredPolicies(value).get(scope.projectId);
	if (policy && policy.organizationId !== scope.organizationId) {
		throw new SandboxProjectPolicyError(
			"Sandbox project policy no longer matches organization ownership",
		);
	}
	return policy;
}

/** Operator-owned project policy, never derived from a worker-supplied binding name or image. */
export function resolveProjectLaunch(
	scope: SandboxScope,
	launch: SandboxLaunchOptions | undefined,
	existing: SandboxRecord | null,
	provider: string,
	value = process.env.SANDBOX_PROJECT_POLICIES,
	stored?: ProjectPolicy,
): SandboxLaunchOptions | undefined {
	if (scope.externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
		return launch;
	}
	const configured = projectSandboxPolicy(scope, value);
	if (stored?.disabledAt) {
		throw new SandboxProjectPolicyError("Sandbox project policy is disabled");
	}
	if (stored && stored.organizationId !== scope.organizationId) {
		throw new SandboxProjectPolicyError(
			"Sandbox policy organization ownership changed",
		);
	}
	if (
		configured &&
		stored &&
		(configured.image !== stored.image ||
			(configured.capabilityProfile ?? "isolated") !== stored.capabilityProfile)
	) {
		throw new SandboxProjectPolicyError(
			"Database policy conflicts with the operator environment policy",
		);
	}
	const policy = stored ?? configured;
	if (!policy) {
		return launch;
	}
	// Docker image policies carry the hardened container profile (cap-drop ALL,
	// no-new-privileges, pids limit); no other provider can apply it.
	if (provider !== "docker") {
		throw new SandboxProjectPolicyError(
			"Approved Docker image policy cannot run on this sandbox provider",
		);
	}
	if (
		launch?.template ||
		launch?.templateSnapshotId ||
		(launch?.image && launch.image !== policy.image)
	) {
		throw new SandboxProjectPolicyError(
			"Requested sandbox recipe conflicts with its operator-approved project policy",
		);
	}
	if (
		existing &&
		existing.status !== "destroyed" &&
		existing.image !== policy.image
	) {
		throw new SandboxProjectPolicyError(
			"Existing sandbox image differs from the approved policy; use a new sandbox id and reconcile existing work explicitly",
		);
	}
	const profile = policy.capabilityProfile ?? "isolated";
	if (
		!isPinnedSandboxImage(policy.image) ||
		!isSandboxCapabilityProfile(profile)
	) {
		throw new SandboxProjectPolicyError("Invalid stored sandbox recipe");
	}
	if (launch?.capabilityProfile && launch.capabilityProfile !== profile) {
		throw new SandboxProjectPolicyError(
			"Requested capabilities conflict with the approved policy",
		);
	}
	const key = stored
		? `db:${scope.projectId}:${String(stored.revision)}`
		: `env:${policy.image}:${profile}`;
	if (
		existing &&
		existing.status !== "destroyed" &&
		existing.containerId &&
		existing.launchPolicyKey !== key &&
		(stored || profile !== "isolated")
	) {
		throw new SandboxProjectPolicyError(
			"Existing sandbox policy generation is incompatible; reconcile and use a new sandbox id",
		);
	}
	if (launch?.aiToken || launch?.aiUrl) {
		throw new SandboxProjectPolicyError(
			"Policy-managed sandboxes require delegated task AI credentials, not project-wide launch credentials",
		);
	}
	return {
		...launch,
		image: policy.image,
		capabilityProfile: profile,
		launchPolicyKey: key,
	};
}
