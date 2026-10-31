export const PAID_PLANS = ["pro", "enterprise"] as const;

export type PaidPlan = (typeof PAID_PLANS)[number];

export function isPaidPlan(plan: string | null | undefined): plan is PaidPlan {
	return PAID_PLANS.includes(plan as PaidPlan);
}

export type OrganizationPlanName = "free" | PaidPlan;

export const WORKER_JOB_KINDS = [
	"cron",
	"queue",
	"timer",
	"workflow",
	"email",
] as const;

/** Background invocations the platform delivers to a deployment. */
export type WorkerJobKind = (typeof WORKER_JOB_KINDS)[number];

/** What a deployment is invoked for: a client request or a background job. */
export type WorkerInvocationKind = "request" | WorkerJobKind;

/**
 * What a trusted internal request invokes, read from the headers the
 * platform's job dispatchers set. The public ingress strips every `X-Ploy-*`
 * header, so a client cannot pass itself off as a job.
 */
export function workerInvocationKind(
	header: (name: string) => string | null | undefined,
): WorkerInvocationKind {
	if (header("X-Ploy-Trusted-Internal") !== "true") {
		return "request";
	}
	if (header("X-Ploy-Cron-Trigger") === "true") {
		return "cron";
	}
	if (header("X-Ploy-Queue-Message")) {
		return "queue";
	}
	if (header("X-Ploy-Workflow-Execute")) {
		return "workflow";
	}
	if (header("X-Ploy-Timer-Fire")) {
		return "timer";
	}
	if (header("X-Ploy-Email-Trigger") === "true") {
		return "email";
	}
	return "request";
}

/**
 * Default CPU time one request may spend running a deployment's JavaScript.
 * The handler runs every deployment on a single workerd thread per process, so
 * this bounds how long one request can hold that thread and stall the rest.
 */
export const DEFAULT_WORKER_CPU_LIMIT_MS: Record<OrganizationPlanName, number> =
	{
		free: 1_000,
		pro: 30_000,
		enterprise: 300_000,
	};

/**
 * Default CPU time per background invocation: one cron run, one queue message,
 * one timer fire, or one workflow invocation. The handler's workflow runtime
 * suspends after every step, so a workflow invocation runs one step; runtimes
 * that predate suspension run every step in one invocation. Jobs
 * have no client waiting on them and do batch work, so they get at least as much as a
 * request, but stay bounded because they share the same thread.
 */
export const DEFAULT_WORKER_JOB_CPU_LIMIT_MS: Record<
	WorkerJobKind,
	Record<OrganizationPlanName, number>
> = {
	cron: { free: 10_000, pro: 300_000, enterprise: 900_000 },
	queue: { free: 5_000, pro: 30_000, enterprise: 300_000 },
	timer: { free: 5_000, pro: 30_000, enterprise: 300_000 },
	workflow: { free: 15_000, pro: 300_000, enterprise: 900_000 },
	email: { free: 5_000, pro: 30_000, enterprise: 300_000 },
};

/** CPU limit per background invocation kind; an absent kind has no limit. */
export type WorkerJobCpuLimitsMs = Partial<Record<WorkerJobKind, number>>;

function planName(plan: string | null | undefined): OrganizationPlanName {
	return plan === "pro" || plan === "enterprise" ? plan : "free";
}

/**
 * `WORKER_CPU_LIMIT_MS_<PLAN>` for requests, `WORKER_CPU_LIMIT_MS_<KIND>_<PLAN>`
 * for jobs, e.g. `WORKER_CPU_LIMIT_MS_CRON_FREE`.
 */
export function workerCpuLimitEnvName(
	kind: WorkerInvocationKind,
	plan: OrganizationPlanName,
): string {
	const parts = kind === "request" ? [plan] : [kind, plan];
	return `WORKER_CPU_LIMIT_MS_${parts.join("_").toUpperCase()}`;
}

/**
 * CPU limit in milliseconds for one `kind` invocation of a deployment owned by
 * an organization on `plan`, or undefined for no limit. Unknown plans get the
 * free limit. The environment variable from `workerCpuLimitEnvName()`
 * overrides the default; `0` turns the limit off.
 */
export function resolveWorkerCpuLimitMs(
	plan: string | null | undefined,
	env: Record<string, string | undefined>,
	kind: WorkerInvocationKind = "request",
): number | undefined {
	const name = planName(plan);
	const raw = env[workerCpuLimitEnvName(kind, name)]?.trim();
	if (raw) {
		const parsed = Number(raw);
		if (Number.isInteger(parsed) && parsed >= 0) {
			return parsed === 0 ? undefined : parsed;
		}
	}
	return kind === "request"
		? DEFAULT_WORKER_CPU_LIMIT_MS[name]
		: DEFAULT_WORKER_JOB_CPU_LIMIT_MS[kind][name];
}

/** CPU limits for every background invocation kind on `plan`. */
export function resolveWorkerJobCpuLimitsMs(
	plan: string | null | undefined,
	env: Record<string, string | undefined>,
): WorkerJobCpuLimitsMs {
	return Object.fromEntries(
		WORKER_JOB_KINDS.map((kind) => [
			kind,
			resolveWorkerCpuLimitMs(plan, env, kind),
		]),
	);
}

/**
 * Default log and analytics retention per plan, in days, matching the pricing
 * page. An organization's `logRetentionDays` overrides it.
 */
export const PLAN_LOG_RETENTION_DAYS: Record<OrganizationPlanName, number> = {
	free: 3,
	pro: 90,
	enterprise: 365,
};

/** Bounds for an organization's retention override. */
export const LOG_RETENTION_DAYS_MIN = 1;
export const LOG_RETENTION_DAYS_MAX = 3650;

/** Retention in days for an organization: its override, else the plan default. */
export function resolveLogRetentionDays(
	plan: string | null | undefined,
	override: number | null | undefined,
): number {
	return override ?? PLAN_LOG_RETENTION_DAYS[planName(plan)];
}

/** Background invocations the broker admits under a per-project cap. */
export const ADMITTED_JOB_KINDS = ["cron", "queue", "workflow"] as const;

export type AdmittedJobKind = (typeof ADMITTED_JOB_KINDS)[number];

/**
 * How many invocations of one kind a project may have in flight at once. Every
 * job of a project runs on the handler pod that owns its host, so this bounds
 * how much of that pod's thread one project's backlog can claim.
 */
export const DEFAULT_WORKER_JOB_CONCURRENCY: Record<
	AdmittedJobKind,
	Record<OrganizationPlanName, number>
> = {
	cron: { free: 1, pro: 2, enterprise: 5 },
	queue: { free: 2, pro: 10, enterprise: 25 },
	workflow: { free: 2, pro: 10, enterprise: 25 },
};

/** `WORKER_JOB_CONCURRENCY_<KIND>_<PLAN>`, e.g. `WORKER_JOB_CONCURRENCY_QUEUE_PRO`. */
export function workerJobConcurrencyEnvName(
	kind: AdmittedJobKind,
	plan: OrganizationPlanName,
): string {
	return `WORKER_JOB_CONCURRENCY_${kind.toUpperCase()}_${plan.toUpperCase()}`;
}

function positiveIntegerOverride(raw: string | undefined): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) {
		return undefined;
	}
	const parsed = Number(trimmed);
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Concurrency cap per plan for one job kind. The environment variable from
 * `workerJobConcurrencyEnvName()` overrides the default; `0` is ignored, since
 * a cap of zero would stop the project's jobs altogether.
 */
export function resolveWorkerJobConcurrency(
	kind: AdmittedJobKind,
	env: Record<string, string | undefined>,
): Record<OrganizationPlanName, number> {
	const plans: OrganizationPlanName[] = ["free", ...PAID_PLANS];
	return Object.fromEntries(
		plans.map((plan) => {
			const override = positiveIntegerOverride(
				env[workerJobConcurrencyEnvName(kind, plan)],
			);
			return [
				plan,
				override && override > 0
					? override
					: DEFAULT_WORKER_JOB_CONCURRENCY[kind][plan],
			];
		}),
	) as Record<OrganizationPlanName, number>;
}

/**
 * CPU time an organization's workers may use per calendar month before it is
 * marked over its allowance; undefined means no allowance. At Autopilot list
 * prices a fully used allowance costs about $0.36 (free) and $7 (pro) at 50%
 * handler utilization, inside the Pro subscription.
 */
export const DEFAULT_MONTHLY_CPU_ALLOWANCE_MS: Record<
	OrganizationPlanName,
	number | undefined
> = {
	free: 10_000_000,
	pro: 200_000_000,
	enterprise: undefined,
};

/** `WORKER_MONTHLY_CPU_MS_<PLAN>`; `0` removes the allowance. */
export function monthlyCpuAllowanceEnvName(plan: OrganizationPlanName): string {
	return `WORKER_MONTHLY_CPU_MS_${plan.toUpperCase()}`;
}

/** Monthly CPU allowance per plan, with environment overrides applied. */
export function resolveMonthlyCpuAllowanceMs(
	env: Record<string, string | undefined>,
): Record<OrganizationPlanName, number | undefined> {
	const plans: OrganizationPlanName[] = ["free", ...PAID_PLANS];
	return Object.fromEntries(
		plans.map((plan) => {
			const override = positiveIntegerOverride(
				env[monthlyCpuAllowanceEnvName(plan)],
			);
			if (override === undefined) {
				return [plan, DEFAULT_MONTHLY_CPU_ALLOWANCE_MS[plan]];
			}
			return [plan, override === 0 ? undefined : override];
		}),
	) as Record<OrganizationPlanName, number | undefined>;
}

/**
 * Whether an organization over its monthly allowance is stopped: requests get
 * 402 and the broker holds its jobs. `USAGE_LIMITS=enforce` turns it on; by
 * default organizations are only marked, so the allowances can be checked
 * against real usage first.
 */
export function usageLimitsEnforced(
	env: Record<string, string | undefined>,
): boolean {
	return env.USAGE_LIMITS?.trim().toLowerCase() === "enforce";
}
