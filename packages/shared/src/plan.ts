export const PAID_PLANS = ["pro", "enterprise"] as const;

export type PaidPlan = (typeof PAID_PLANS)[number];

export function isPaidPlan(plan: string | null | undefined): plan is PaidPlan {
	return PAID_PLANS.includes(plan as PaidPlan);
}

export type OrganizationPlanName = "free" | PaidPlan;

export const WORKER_JOB_KINDS = ["cron", "queue", "timer", "workflow"] as const;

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
 * one timer fire, or one workflow execution attempt (all of its steps). Jobs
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
