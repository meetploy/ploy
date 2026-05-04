import { and, eq, ne, or, isNull, sql } from "drizzle-orm";

import { CronExecutionStatus, db, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const HANDLER_URL = process.env.HANDLER_URL || "http://localhost:8080";
const CRON_POLL_INTERVAL_MS = Number(process.env.CRON_POLL_INTERVAL) || 15_000;

interface CronField {
	values: Set<number>;
}

function parseCronField(field: string, min: number, max: number): CronField {
	const values = new Set<number>();

	for (const part of field.split(",")) {
		const trimmed = part.trim();

		if (trimmed === "*") {
			for (let i = min; i <= max; i++) {
				values.add(i);
			}
			continue;
		}

		const stepMatch = trimmed.match(/^(.+)\/(\d+)$/);
		if (stepMatch) {
			const step = parseInt(stepMatch[2], 10);
			const base = stepMatch[1];

			let start = min;
			let end = max;

			if (base !== "*") {
				const rangeMatch = base.match(/^(\d+)-(\d+)$/);
				if (rangeMatch) {
					start = parseInt(rangeMatch[1], 10);
					end = parseInt(rangeMatch[2], 10);
				} else {
					start = parseInt(base, 10);
				}
			}

			if (start < min || start > max || end < min || end > max) {
				throw new Error(
					`Cron field range ${start}-${end} is out of bounds (${min}-${max})`,
				);
			}

			for (let i = start; i <= end; i += step) {
				values.add(i);
			}
			continue;
		}

		const rangeMatch = trimmed.match(/^(\d+)-(\d+)$/);
		if (rangeMatch) {
			const start = parseInt(rangeMatch[1], 10);
			const end = parseInt(rangeMatch[2], 10);
			if (start < min || start > max || end < min || end > max) {
				throw new Error(
					`Cron field range ${start}-${end} is out of bounds (${min}-${max})`,
				);
			}
			for (let i = start; i <= end; i++) {
				values.add(i);
			}
			continue;
		}

		const num = parseInt(trimmed, 10);
		if (isNaN(num)) {
			throw new Error(`Invalid cron field value: '${trimmed}'`);
		}
		if (num < min || num > max) {
			throw new Error(
				`Cron field value ${num} is out of range (${min}-${max})`,
			);
		}
		values.add(num);
	}

	return { values };
}

function parseCronExpression(expression: string): CronField[] {
	const parts = expression.trim().split(/\s+/);
	if (parts.length !== 5) {
		throw new Error(
			`Invalid cron expression: ${expression} (expected 5 fields)`,
		);
	}

	return [
		parseCronField(parts[0], 0, 59),
		parseCronField(parts[1], 0, 23),
		parseCronField(parts[2], 1, 31),
		parseCronField(parts[3], 1, 12),
		parseCronField(parts[4], 0, 6),
	];
}

function cronMatchesDate(fields: CronField[], date: Date): boolean {
	return (
		fields[0].values.has(date.getUTCMinutes()) &&
		fields[1].values.has(date.getUTCHours()) &&
		fields[2].values.has(date.getUTCDate()) &&
		fields[3].values.has(date.getUTCMonth() + 1) &&
		fields[4].values.has(date.getUTCDay())
	);
}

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
		const response = await fetch(`${HANDLER_URL}/_ploy/cron/trigger`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Cron-Trigger": "true",
				"X-Ploy-Cron-Name": binding.bindingName,
				"X-Ploy-Cron-Expression": binding.cronExpression,
				"X-Ploy-Cron-Execution-Id": execution.id,
				"X-Ploy-Cron-Scheduled-Time": String(scheduledTime.getTime()),
				"X-Ploy-Host": deploymentHost,
				"X-Trace-Id": execution.id,
			},
			body: JSON.stringify({
				cron: binding.cronExpression,
				scheduledTime: scheduledTime.getTime(),
			}),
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
