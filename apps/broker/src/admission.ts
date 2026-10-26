import { sql, type SQL } from "drizzle-orm";

import {
	resolveWorkerJobConcurrency,
	usageLimitsEnforced,
	type AdmittedJobKind,
} from "@meetploy/shared";

/**
 * SQL for the number of `kind` jobs one project on `plan` may have in flight.
 * An unknown or missing plan gets the free cap. Built per call: Drizzle mutates
 * an embedded fragment, so a shared instance would corrupt across statements.
 */
export function jobConcurrencySql(kind: AdmittedJobKind, plan: SQL): SQL {
	const caps = resolveWorkerJobConcurrency(kind, process.env);
	return sql`(case ${plan}::text when 'enterprise' then ${caps.enterprise}::int when 'pro' then ${caps.pro}::int else ${caps.free}::int end)`;
}

/**
 * SQL predicate that is true while the organization's jobs are held because it
 * is over its monthly allowance. Always false unless `USAGE_LIMITS=enforce`.
 */
export function usageHeldSql(usageLimitedAt: SQL): SQL {
	return usageLimitsEnforced(process.env)
		? sql`(${usageLimitedAt} is not null)`
		: sql`false`;
}

export function jobConcurrency(
	kind: AdmittedJobKind,
	plan: string | null | undefined,
): number {
	const caps = resolveWorkerJobConcurrency(kind, process.env);
	return plan === "pro" || plan === "enterprise" ? caps[plan] : caps.free;
}
