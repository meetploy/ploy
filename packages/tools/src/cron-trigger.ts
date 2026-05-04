import { CronExecutionStatus, db, eq, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";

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
		const [updated] = await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				completedAt: new Date(),
				durationMs,
				errorMessage: errorText.slice(0, 4000),
			})
			.where(eq(tables.cronExecution.id, execution.id))
			.returning();

		logger.error("Cron execution failed", {
			bindingName: binding.bindingName,
			status: response.status,
			error: errorText,
		});

		return updated;
	} catch (err) {
		const durationMs = Date.now() - startedAt;
		const errorMessage = err instanceof Error ? err.message : String(err);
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
			error: errorMessage,
		});

		return updated;
	}
}
