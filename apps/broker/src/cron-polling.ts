import { and, eq, ne, or, isNull, sql } from "drizzle-orm";

import { CronExecutionStatus, db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	cronMatchesDate,
	parseCronExpression,
	type CronField,
} from "@meetploy/shared";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const CRON_POLL_INTERVAL_MS = Number(process.env.CRON_POLL_INTERVAL) || 15_000;

async function triggerCron(
	binding: typeof tables.projectCronBinding.$inferSelect,
	scheduledTime: Date,
): Promise<void> {
	const project = await db.query.project.findFirst({
		where: { id: { eq: binding.projectId } },
	});
	if (!project) {
		logger.warn("Cron binding has no project, skipping", {
			bindingId: binding.id,
		});
		return;
	}

	const deploymentHost = binding.deploymentHost ?? project.deploymentUrl;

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
			await db
				.update(tables.cronExecution)
				.set({
					status: CronExecutionStatus.COMPLETED,
					completedAt: new Date(),
					durationMs,
				})
				.where(eq(tables.cronExecution.id, execution.id));

			logger.info("Cron execution completed", {
				bindingName: binding.bindingName,
				durationMs,
			});
		} else {
			const errorText = await response.text();
			await db
				.update(tables.cronExecution)
				.set({
					status: CronExecutionStatus.FAILED,
					completedAt: new Date(),
					durationMs,
					errorMessage: errorText.slice(0, 4000),
				})
				.where(eq(tables.cronExecution.id, execution.id));

			logger.error("Cron execution failed", {
				bindingName: binding.bindingName,
				status: response.status,
				error: errorText,
			});
		}
	} catch (err) {
		const durationMs = Date.now() - startedAt;
		const errorMessage = err instanceof Error ? err.message : String(err);
		await db
			.update(tables.cronExecution)
			.set({
				status: CronExecutionStatus.FAILED,
				completedAt: new Date(),
				durationMs,
				errorMessage: errorMessage.slice(0, 4000),
			})
			.where(eq(tables.cronExecution.id, execution.id));

		logger.error("Cron execution error", {
			bindingName: binding.bindingName,
			error: errorMessage,
		});
	}
}

async function pollCronBindings(): Promise<void> {
	const now = new Date();
	const currentMinute = Math.floor(now.getTime() / 60_000);

	try {
		const bindings = await db.query.projectCronBinding.findMany({});

		for (const binding of bindings) {
			if (binding.lastTriggeredMinute === currentMinute) {
				continue;
			}

			let fields: CronField[];
			try {
				fields = parseCronExpression(binding.cronExpression);
			} catch (err) {
				logger.error("Invalid cron expression", {
					bindingId: binding.id,
					expression: binding.cronExpression,
					error: err instanceof Error ? err.message : String(err),
				});
				continue;
			}

			if (!cronMatchesDate(fields, now)) {
				continue;
			}

			// Atomically claim this minute to prevent duplicate triggers across
			// multiple broker instances or polling cycles.
			const claimed = await db
				.update(tables.projectCronBinding)
				.set({ lastTriggeredMinute: currentMinute })
				.where(
					and(
						eq(tables.projectCronBinding.id, binding.id),
						or(
							isNull(tables.projectCronBinding.lastTriggeredMinute),
							ne(
								tables.projectCronBinding.lastTriggeredMinute,
								sql`${currentMinute}`,
							),
						),
					),
				)
				.returning();

			if (claimed.length === 0) {
				continue;
			}

			triggerCron(binding, now).catch((err) => {
				logger.error("Unexpected cron trigger error", {
					bindingId: binding.id,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
	} catch (err) {
		logger.error("Error polling cron bindings", {
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

export function startCronPolling(): () => Promise<void> {
	const interval = setInterval(() => {
		void pollCronBindings();
	}, CRON_POLL_INTERVAL_MS);

	logger.info("Cron polling started", {
		intervalMs: CRON_POLL_INTERVAL_MS,
	});

	return async () => {
		clearInterval(interval);
	};
}
