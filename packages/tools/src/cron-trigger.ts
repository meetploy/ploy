import {
	and,
	CronExecutionStatus,
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import { recordPlatformOperation } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { CRON_RUN_LIMIT_MS, cronRunLimitMs } from "@meetploy/shared";

import { wasNeverSent } from "./call-failure.js";
import { handlerInternalFetch } from "./handler-affinity.js";
import {
	recordProjectFailure,
	type ProjectFailure,
} from "./project-failure-log.js";

const MAX_ERROR_CAUSE_DEPTH = 5;

function formatErrorChain(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}

	let result = `${error.name}: ${error.message}`;
	const seen = new Set<unknown>();
	let cause: unknown = error.cause;
	let depth = 0;

	while (
		cause !== null &&
		cause !== undefined &&
		depth < MAX_ERROR_CAUSE_DEPTH
	) {
		if (seen.has(cause)) {
			result += "\nCaused by: [cycle detected in error causes]";
			break;
		}
		seen.add(cause);

		if (cause instanceof Error) {
			result += `\nCaused by: ${cause.name}: ${cause.message}`;
			cause = cause.cause;
		} else {
			result += `\nCaused by: ${typeof cause === "string" ? cause : JSON.stringify(cause)}`;
			break;
		}

		depth++;
	}

	if (cause !== null && cause !== undefined && depth >= MAX_ERROR_CAUSE_DEPTH) {
		result += "\nCaused by: [additional error causes truncated]";
	}

	return result;
}

/** The `error` of the wrapper's JSON answer, or the body as it came. */
function responseError(status: number, body: string): string {
	try {
		const parsed: unknown = JSON.parse(body);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"error" in parsed &&
			typeof parsed.error === "string" &&
			parsed.error
		) {
			return parsed.error;
		}
	} catch {
		// Not JSON: report the body as it is.
	}
	return body.trim() || `HTTP ${String(status)}`;
}

/** A failed cron run as the project's logs, issues and alerts show it. */
export function cronFailure(
	binding: typeof tables.projectCronBinding.$inferSelect,
	execution: Pick<typeof tables.cronExecution.$inferSelect, "id">,
	error: string,
): ProjectFailure {
	return {
		projectId: binding.projectId,
		source: "cron",
		type: "CronExecutionError",
		subject: binding.bindingName,
		summary: `Cron ${binding.bindingName} failed`,
		error,
		requestUrl: `/_ploy/cron/${encodeURIComponent(binding.bindingName)}`,
		traceId: execution.id,
		metadata: {
			cronBindingId: binding.id,
			cronExecutionId: execution.id,
			cronExpression: binding.cronExpression,
		},
	};
}

export interface TriggerCronOptions {
	scheduledTime?: Date;
}

export async function triggerCronBinding(
	binding: typeof tables.projectCronBinding.$inferSelect,
	options: TriggerCronOptions = {},
): Promise<typeof tables.cronExecution.$inferSelect> {
	const project = await db.query.project.findFirst({
		where: { id: { eq: binding.projectId } },
		with: { organization: { columns: { status: true, plan: true } } },
	});
	if (!project) {
		throw new Error(`Cron binding ${binding.id} has no project`);
	}
	if (
		project.status !== ProjectStatus.ACTIVE ||
		project.organization?.status !== OrganizationStatus.ACTIVE
	) {
		throw new Error(
			`Cron binding ${binding.id} belongs to a deleted project or organization`,
		);
	}

	// Crons always run the project's production deployment, so they follow its
	// current URL: the binding's stored host goes stale when the project is
	// renamed.
	const deploymentHost = project.deploymentUrl;
	const scheduledTime = options.scheduledTime ?? new Date();

	const [execution] = await db
		.insert(tables.cronExecution)
		.values({
			projectCronBindingId: binding.id,
			bindingName: binding.bindingName,
			cronExpression: binding.cronExpression,
			deploymentHost,
			scheduledTime,
			triggeredAt: new Date(),
			status: CronExecutionStatus.RUNNING,
		})
		.returning();

	return await deliverCronRun(binding, execution, {
		deploymentHost,
		scheduledTime,
		plan: project.organization.plan,
	});
}

/** What the project reads about a run whose call got no answer. */
function cutOffReason(
	error: unknown,
	limitMs: number,
	isPastLimit: boolean,
): string {
	const consequence =
		"The run is not started again; the trigger goes on at its next scheduled time. The handler's code may still be running.";
	if (isPastLimit) {
		const onPlan = limitMs < CRON_RUN_LIMIT_MS ? " on the Free plan" : "";
		return `Cut off after ${String(limitMs / 60_000)} minutes, the limit${onPlan} for one cron run. ${consequence}`;
	}
	return wasNeverSent(error)
		? formatErrorChain(error)
		: `Cut off: the connection to the handler broke before the run ended. ${consequence}\n${formatErrorChain(error)}`;
}

/** Sends a run that is already recorded as running, and records its outcome. */
export async function deliverCronRun(
	binding: typeof tables.projectCronBinding.$inferSelect,
	execution: typeof tables.cronExecution.$inferSelect,
	{
		deploymentHost,
		scheduledTime,
		plan,
	}: { deploymentHost: string; scheduledTime: Date; plan: string | undefined },
): Promise<typeof tables.cronExecution.$inferSelect> {
	const startedAt = Date.now();
	const limitMs = cronRunLimitMs(plan, process.env);
	const signal = AbortSignal.timeout(limitMs);
	let answered = false;

	try {
		// All trigger metadata is carried in headers — sending no body keeps
		// the worker handler from leaving an unread request stream open after
		// it returns its response (workerd: "Can't read from request stream
		// after response has been sent.").
		const response = await handlerInternalFetch(
			deploymentHost,
			"/_ploy/cron/trigger",
			{
				method: "POST",
				headers: {
					"X-Ploy-Cron-Trigger": "true",
					"X-Ploy-Cron-Binding-Id": binding.id,
					"X-Ploy-Cron-Name": binding.bindingName,
					"X-Ploy-Cron-Expression": binding.cronExpression,
					"X-Ploy-Cron-Execution-Id": execution.id,
					"X-Ploy-Cron-Scheduled-Time": String(scheduledTime.getTime()),
					"X-Ploy-Host": deploymentHost,
					"X-Trace-Id": execution.id,
				},
				signal,
			},
		);
		answered = true;

		const durationMs = Date.now() - startedAt;

		if (response.ok) {
			const [updated] = await db
				.update(tables.cronExecution)
				.set({
					status: CronExecutionStatus.COMPLETED,
					completedAt: new Date(),
					durationMs,
				})
				.where(
					and(
						eq(tables.cronExecution.id, execution.id),
						eq(tables.cronExecution.status, CronExecutionStatus.RUNNING),
					),
				)
				.returning();
			if (updated) {
				recordPlatformOperation("cron", "success");
				recordPlatformOperation("cron_attempt", "success");
			}

			logger.info("Cron execution completed", {
				bindingName: binding.bindingName,
				durationMs,
			});

			return (
				updated ??
				(await db.query.cronExecution.findFirst({
					where: { id: { eq: execution.id } },
				})) ??
				execution
			);
		}

		const errorText = await response.text();
		const [updated] = await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				completedAt: new Date(),
				durationMs,
				errorMessage: errorText.slice(0, 4000),
			})
			.where(
				and(
					eq(tables.cronExecution.id, execution.id),
					eq(tables.cronExecution.status, CronExecutionStatus.RUNNING),
				),
			)
			.returning();
		if (updated) {
			recordPlatformOperation("cron", "failure");
			recordPlatformOperation("cron_attempt", "failure");
			await recordProjectFailure(
				cronFailure(
					binding,
					execution,
					responseError(response.status, errorText),
				),
			);
		}

		logger.warn("Cron execution failed", {
			bindingName: binding.bindingName,
			status: response.status,
			error: errorText,
		});

		return (
			updated ??
			(await db.query.cronExecution.findFirst({
				where: { id: { eq: execution.id } },
			})) ??
			execution
		);
	} catch (err) {
		const durationMs = Date.now() - startedAt;
		const errorMessage = answered
			? formatErrorChain(err)
			: cutOffReason(err, limitMs, signal.aborted);
		const [updated] = await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				completedAt: new Date(),
				durationMs,
				errorMessage: errorMessage.slice(0, 4000),
			})
			.where(
				and(
					eq(tables.cronExecution.id, execution.id),
					eq(tables.cronExecution.status, CronExecutionStatus.RUNNING),
				),
			)
			.returning();
		if (updated) {
			recordPlatformOperation("cron", "failure");
			recordPlatformOperation("cron_attempt", "failure");
			await recordProjectFailure(cronFailure(binding, execution, errorMessage));
		}

		logger.warn("Cron execution error", {
			bindingName: binding.bindingName,
			deploymentHost,
			err: err instanceof Error ? err : new Error(String(err)),
			error: errorMessage,
		});

		return (
			updated ??
			(await db.query.cronExecution.findFirst({
				where: { id: { eq: execution.id } },
			})) ??
			execution
		);
	}
}
