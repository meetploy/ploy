export const PAID_PLANS = ["pro", "enterprise"] as const;

export type PaidPlan = (typeof PAID_PLANS)[number];

export function isPaidPlan(plan: string | null | undefined): plan is PaidPlan {
	return PAID_PLANS.includes(plan as PaidPlan);
}

export type OrganizationPlanName = "free" | PaidPlan;

/**
 * Default CPU time one request may spend running a deployment's JavaScript.
 * The handler runs every deployment on a single workerd thread per process, so
 * this bounds how long one request can hold that thread and stall the rest.
 */
export const DEFAULT_WORKER_CPU_LIMIT_MS: Record<OrganizationPlanName, number> =
	{
		free: 1_000,
		pro: 5_000,
		enterprise: 30_000,
	};

const WORKER_CPU_LIMIT_ENV: Record<OrganizationPlanName, string> = {
	free: "WORKER_CPU_LIMIT_MS_FREE",
	pro: "WORKER_CPU_LIMIT_MS_PRO",
	enterprise: "WORKER_CPU_LIMIT_MS_ENTERPRISE",
};

/**
 * CPU limit in milliseconds for a request to a deployment owned by an
 * organization on `plan`, or undefined for no limit. Unknown plans get the
 * free limit. `WORKER_CPU_LIMIT_MS_<PLAN>` overrides the default; `0` turns
 * the limit off for that plan.
 */
export function resolveWorkerCpuLimitMs(
	plan: string | null | undefined,
	env: Record<string, string | undefined>,
): number | undefined {
	const planName: OrganizationPlanName =
		plan === "pro" || plan === "enterprise" ? plan : "free";
	const raw = env[WORKER_CPU_LIMIT_ENV[planName]]?.trim();
	if (raw) {
		const parsed = Number(raw);
		if (Number.isInteger(parsed) && parsed >= 0) {
			return parsed === 0 ? undefined : parsed;
		}
	}
	return DEFAULT_WORKER_CPU_LIMIT_MS[planName];
}
