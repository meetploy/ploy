import { CLEANUP_STEPS } from "@/request-logs-cleanup/steps.js";
import { CLEAN_WORK_STEPS } from "@/request-logs-cleanup/work.js";

import { db, sql, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { REQUEST_LOGS_SETTLE_SECONDS } from "@meetploy/shared";

import type { CleanupScope } from "@/request-logs-cleanup/batch.js";
import type { RequestLogsCleanupPosition } from "@meetploy/db";

/** How long one project is worked on before the next one has its turn. */
const TURN_MS = 5000;
/** Leaves room for other queries. */
const BATCH_PAUSE_MS = 100;
const RETRY_MS = 60_000;
/** How often it looks for work that has ended since. */
const WAITING_WORK_MS = 3_600_000;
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
		where: {
			OR: [{ completedAt: { isNull: true } }, { waitingWork: true }],
			runAfter: { lte: new Date() },
		},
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
		position = result.state === "done" ? null : (result.position ?? null);
		const completed = index === CLEANUP_STEPS.length;
		const saved = await save(
			cleanup,
			completed
				? await completedState(cleanup)
				: {
						step: CLEANUP_STEPS[index].name,
						position,
						lastError: null,
						runAfter: new Date(
							result.state === "waiting" ? Date.now() + RETRY_MS : Date.now(),
						),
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

/** Work that still goes on does not hold it up: it is cleaned when it ends. */
async function completedState({
	projectId,
	completedAt,
}: Cleanup): Promise<Partial<Cleanup>> {
	const waiting = await db.query.projectRequestLogsCleanupRow.findFirst({
		where: { projectId: { eq: projectId } },
		columns: { id: true },
	});
	return {
		step: waiting ? CLEAN_WORK_STEPS[0].name : null,
		position: null,
		lastError: null,
		waitingWork: waiting !== undefined,
		runAfter: new Date(Date.now() + WAITING_WORK_MS),
		completedAt: completedAt ?? new Date(),
	};
}
