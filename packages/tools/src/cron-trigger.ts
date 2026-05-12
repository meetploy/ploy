import { CronExecutionStatus, db, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";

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

// Worker wrappers return `{ success: false, error: "<formatted stack + causes>" }`
// for failed cron triggers. Unwrap the `error` field so the persisted
// errorMessage is the human-readable error chain rather than the JSON envelope
// (where newlines and quotes render as literal `\n` / `\"` in the dashboard).
function extractWorkerErrorMessage(errorText: string): string {
	const trimmed = errorText.trim();
	if (!trimmed.startsWith("{")) {
		return errorText;
	}
	try {
		const parsed = JSON.parse(trimmed) as { error?: unknown };
		if (typeof parsed.error === "string" && parsed.error.length > 0) {
			return parsed.error;
		}
	} catch {
		// fall through
	}
	return errorText;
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
	});
	if (!project) {
		throw new Error(`Cron binding ${binding.id} has no project`);
	}

	const deploymentHost = binding.deploymentHost ?? project.deploymentUrl;
	const scheduledTime = options.scheduledTime ?? new Date();

	const [execution] = await db
		.insert(tables.cronExecution)
		.values({
			projectCronBindingId: binding.id,
			projectId: binding.projectId,
			organizationId: project.organizationId,
			bindingName: binding.bindingName,
			cronExpression: binding.cronExpression,
			deploymentHost,
			scheduledTime,
			triggeredAt: new Date(),
			status: CronExecutionStatus.RUNNING,
		})
		.returning();

	const startedAt = Date.now();

	try {
		// All trigger metadata is carried in headers — sending no body keeps
		// the worker handler from leaving an unread request stream open after
		// it returns its response (workerd: "Can't read from request stream
		// after response has been sent.").
		const response = await fetch(`${HANDLER_URL}/_ploy/cron/trigger`, {
			method: "POST",
			headers: {
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Name": binding.bindingName,
				"X-Ploy-Cron-Expression": binding.cronExpression,
				"X-Ploy-Cron-Execution-Id": execution.id,
				"X-Ploy-Cron-Scheduled-Time": String(scheduledTime.getTime()),
				"X-Ploy-Host": deploymentHost,
				"X-Trace-Id": execution.id,
			},
		});

		const durationMs = Date.now() - startedAt;

		if (response.ok) {
			const [updated] = await db
				.update(tables.cronExecution)
				.set({
					status: CronExecutionStatus.COMPLETED,
					completedAt: new Date(),
					durationMs,
				})
				.where(eq(tables.cronExecution.id, execution.id))
				.returning();

			logger.info("Cron execution completed", {
				bindingName: binding.bindingName,
				durationMs,
			});

			return updated;
		}

		const errorText = await response.text();
		const errorMessage = extractWorkerErrorMessage(errorText);
		const [updated] = await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				completedAt: new Date(),
				durationMs,
				errorMessage: errorMessage.slice(0, 4000),
			})
			.where(eq(tables.cronExecution.id, execution.id))
			.returning();

		logger.error("Cron execution failed", {
			bindingName: binding.bindingName,
			status: response.status,
			error: errorMessage,
		});

		return updated;
	} catch (err) {
		const durationMs = Date.now() - startedAt;
		const errorMessage = formatErrorChain(err);
		const [updated] = await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				completedAt: new Date(),
				durationMs,
				errorMessage: errorMessage.slice(0, 4000),
			})
			.where(eq(tables.cronExecution.id, execution.id))
			.returning();

		logger.error("Cron execution error", {
			bindingName: binding.bindingName,
			handlerUrl: HANDLER_URL,
			deploymentHost,
			err: err instanceof Error ? err : new Error(String(err)),
			error: errorMessage,
		});

		return updated;
	}
}
