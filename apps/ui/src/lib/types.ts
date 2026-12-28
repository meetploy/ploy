import type {
	BuildMachineType,
	DeploymentProtection,
	Organization as DbOrganization,
	OrganizationStatus,
	OrganizationPlan,
	OrganizationRole,
	Project as DbProject,
	ProjectStatus,
	ProjectVisibility,
	ProjectKind,
	Repository as DbRepository,
	RepositoryStatus,
	RequestLogs,
	User as DbUser,
} from "@meetploy/db";

type SerializeEnum<T> = T extends OrganizationStatus
	? `${OrganizationStatus}`
	: T extends OrganizationPlan
		? `${OrganizationPlan}`
		: T extends ProjectStatus
			? `${ProjectStatus}`
			: T extends ProjectVisibility
				? `${ProjectVisibility}`
				: T extends ProjectKind
					? `${ProjectKind}`
					: T extends RepositoryStatus
						? `${RepositoryStatus}`
						: T extends BuildMachineType
							? `${BuildMachineType}`
							: T extends DeploymentProtection
								? `${DeploymentProtection}`
								: T extends RequestLogs
									? `${RequestLogs}`
									: T;

type Serialize<T> = T extends Date
	? string
	: T extends object
		? { [K in keyof T]: Serialize<T[K]> }
		: SerializeEnum<T>;

// Monthly usage accounting stays internal to billing, the log retention
// override is set by platform admins, and subscription state comes from
// GET /billing/{orgId}; the organization endpoints return none of them.
export type Organization = Serialize<
	Omit<
		DbOrganization,
		| "usageCpuMs"
		| "usagePeriodStart"
		| "usageLimitedAt"
		| "logRetentionDays"
		| "stripeCustomerId"
		| "stripeSubscriptionId"
		| "subscriptionStatus"
		| "trialEndsAt"
		| "activatedAt"
	>
> & {
	userRole: `${OrganizationRole}`;
};
export type Project = Serialize<DbProject>;
export type Repository = Serialize<DbRepository>;
export type User = Serialize<DbUser> & {
	hasOrganization: boolean;
	paymentMethodRequired: boolean;
	hasGitHubAccount: boolean;
};
