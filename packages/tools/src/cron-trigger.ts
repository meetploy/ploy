import { randomUUID } from "node:crypto";

import {
	and,
	CronExecutionStatus,
	db,
	eq,
	OrganizationStatus,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import {
	projectLogsOff,
	storedTimeSql,
	timeSql,
} from "@meetploy/db/anonymous-rows";
import {
	recordPlatformOperation,
	runProjectWork,
} from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";

import { handlerInternalFetch } from "./handler-affinity.js";
import { recordProjectFailure } from "./project-failure-log.js";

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

async function recordCronFailure(
	binding: typeof tables.projectCronBinding.$inferSelect,
	execution: typeof tables.cronExecution.$inferSelect,
	error: string,
): Promise<void> {
	await recordProjectFailure({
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
			cronExpression: binding.cronExpression,
		},
		runMetadata: { cronExecutionId: execution.id },
	});
}

/**
 * What a new run says about time. With request logs off, `scheduledTime` and
 * `triggeredAt` are exact only until it ends, see `settledCronTimes`. The
 * default id would be made of the exact time.
 */
export function cronRunIdentity(requestLogsOff: boolean) {
	return requestLogsOff
		? { id: randomUUID(), createdAt: fullHour(Date.now()) }
		: undefined;
}

/** The times of a run that has ended, for the update that ends it. */
export function settledCronTimes(
	projectId: Parameters<typeof storedTimeSql>[0],
	completedAt = new Date(),
) {
	const { cronExecution } = tables;
	return {
		createdAt: storedTimeSql(projectId, cronExecution.createdAt),
		scheduledTime: storedTimeSql(projectId, cronExecution.scheduledTime),
		triggeredAt: storedTimeSql(projectId, cronExecution.triggeredAt),
		completedAt: storedTimeSql(
			projectId,
			timeSql(completedAt, cronExecution.completedAt),
		),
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
		with: { organization: { columns: { status: true } } },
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
	const requestLogsOff = projectLogsOff(project);

	const [execution] = await db
		.insert(tables.cronExecution)
		.values({
			...cronRunIdentity(requestLogsOff),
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
		requestLogsOff,
	});
}

interface CronDelivery {
	deploymentHost: string;
	scheduledTime: Date;
}

/** Sends a run that is already recorded as running, and records its outcome. */
export async function deliverCronRun(
	binding: typeof tables.projectCronBinding.$inferSelect,
	execution: typeof tables.cronExecution.$inferSelect,
	{ requestLogsOff, ...delivery }: CronDelivery & { requestLogsOff: boolean },
): Promise<typeof tables.cronExecution.$inferSelect> {
	return await runProjectWork(
		requestLogsOff,
		async () => await sendCronRun(binding, execution, delivery),
	);
}

async function sendCronRun(
	binding: typeof tables.projectCronBinding.$inferSelect,
	execution: typeof tables.cronExecution.$inferSelect,
	{ deploymentHost, scheduledTime }: CronDelivery,
): Promise<typeof tables.cronExecution.$inferSelect> {
	const startedAt = Date.now();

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
			},
		);

		const durationMs = Date.now() - startedAt;

		if (response.ok) {
			const [updated] = await db
				.update(tables.cronExecution)
				.set({
					status: CronExecutionStatus.COMPLETED,
					...settledCronTimes(binding.projectId),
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
				...settledCronTimes(binding.projectId),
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
			await recordCronFailure(
				binding,
				execution,
				responseError(response.status, errorText),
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
		const errorMessage = formatErrorChain(err);
		const [updated] = await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				...settledCronTimes(binding.projectId),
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
			await recordCronFailure(binding, execution, errorMessage);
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
