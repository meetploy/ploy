import {
	CLEANUP_STEPS,
	type CleanupScope,
} from "@/request-logs-cleanup/steps.js";

import { db, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { REQUEST_LOGS_SETTLE_SECONDS } from "@meetploy/shared";

import type { RequestLogsCleanupPosition } from "@meetploy/db";

/** How long one project is worked on before the next one has its turn. */
const TURN_MS = 5000;
/** Leaves room for other queries. */
const BATCH_PAUSE_MS = 100;
const RETRY_MS = 60_000;
/** Projects in one run of the job; the next run goes on with the rest. */
const PROJECTS_PER_RUN = 10;

type Cleanup = typeof tables.projectRequestLogsCleanup.$inferSelect;

async function pause(): Promise<void> {
	await new Promise((resolve) => {
		setTimeout(resolve, BATCH_PAUSE_MS);
	});
}

/**
 * Deletes what was stored about the requests of projects before their request
 * logs were turned off, see docs/request-logs-setting.md.
 */
export async function processRequestLogsCleanupJob(): Promise<void> {
	const due = await db.query.projectRequestLogsCleanup.findMany({
		where: { completedAt: { isNull: true }, runAfter: { lte: new Date() } },
		orderBy: { runAfter: "asc" },
		limit: PROJECTS_PER_RUN,
	});
	for (const cleanup of due) {
		try {
			await cleanProject(cleanup);
		} catch (error) {
			logger.error("Request logs cleanup failed", {
				step: cleanup.step,
				error,
			});
			await save(cleanup, {
				lastError: "The last attempt failed. It is tried again.",
				runAfter: new Date(Date.now() + RETRY_MS),
			});
		}
	}
}

/**
 * Saves the state, unless the setting was changed in between. That starts the
 * cleanup over, or sets a new end.
 */
async function save(
	{ projectId, startedAt, before }: Cleanup,
	values: Partial<Cleanup>,
	addedRows = 0,
): Promise<boolean> {
	const { projectRequestLogsCleanup: table } = tables;
	const result = await db
		.update(table)
		.set({ ...values, rows: sql`${table.rows} + ${addedRows}` })
		.where(
			sql`${table.projectId} = ${projectId}
				and ${table.startedAt} = ${sql.param(startedAt, table.startedAt)}::timestamp
				and ${table.before} is not distinct from ${sql.param(before, table.before)}::timestamp`,
		);
	return (result.rowCount ?? 0) > 0;
}

async function cleanProject(cleanup: Cleanup): Promise<void> {
	const project = await db.query.project.findFirst({
		where: { id: { eq: cleanup.projectId } },
		columns: { organizationId: true },
	});
	if (!project) {
		return;
	}
	const scope: CleanupScope = {
		projectId: cleanup.projectId,
		organizationId: project.organizationId,
		settledAt: new Date(
			cleanup.startedAt.getTime() + REQUEST_LOGS_SETTLE_SECONDS * 1000,
		),
		before: cleanup.before,
	};
	let index = Math.max(
		CLEANUP_STEPS.findIndex(({ name }) => name === cleanup.step),
		0,
	);
	let position: RequestLogsCleanupPosition | null = cleanup.position;
	const end = Date.now() + TURN_MS;
	while (index < CLEANUP_STEPS.length) {
		const result = await CLEANUP_STEPS[index].run(scope, position);
		if (result.state === "done") {
			index++;
		}
		position = result.position ?? null;
		const completed = index === CLEANUP_STEPS.length;
		const saved = await save(
			cleanup,
			{
				step: completed ? null : CLEANUP_STEPS[index].name,
				position,
				lastError: null,
				runAfter: new Date(
					result.state === "waiting" ? Date.now() + RETRY_MS : Date.now(),
				),
				...(completed ? { completedAt: new Date() } : {}),
			},
			result.rows,
		);
		if (!saved || result.state === "waiting" || Date.now() > end) {
			return;
		}
		if (result.state === "more") {
			await pause();
		}
	}
}
