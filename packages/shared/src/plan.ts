export const PAID_PLANS = ["pro", "enterprise"] as const;

export type PaidPlan = (typeof PAID_PLANS)[number];

export function isPaidPlan(plan: string | null | undefined): plan is PaidPlan {
	return PAID_PLANS.includes(plan as PaidPlan);
}
