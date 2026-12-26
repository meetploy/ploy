import { HTTPException } from "hono/http-exception";

import { invalidateSWRCache } from "@meetploy/cache";
import {
	and,
	db,
	eq,
	isNull,
	ne,
	ProjectStatus,
	RequestLogs,
	tables,
} from "@meetploy/db";
import {
	REQUEST_LOGS_CHANGE_SECONDS,
	REQUEST_LOGS_SETTING_ID,
	REQUEST_LOGS_SETTLE_SECONDS,
} from "@meetploy/shared";
import { analyticsCorrelationCacheKey } from "@meetploy/tools/analytics-identity";
import {
	analyticsInUse,
	analyticsInUseMessage,
	lockProductAnalytics,
	turnOffAnalytics,
} from "@meetploy/tools/analytics-request-logs";
import { webAnalyticsSiteCacheKey } from "@meetploy/tools/web-analytics";

const MAX_CHANGES = 100;

/**
 * Whether projects may turn their request logs off. Switched on by an operator
 * once every running release handles such projects.
 */
export async function canTurnRequestLogsOff(): Promise<boolean> {
	const setting = await db.query.systemSetting.findFirst({
		where: { id: { eq: REQUEST_LOGS_SETTING_ID } },
		columns: { enabled: true },
	});
	return setting?.enabled ?? false;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Starts the deletion of what is stored about the requests of a project. */
async function startCleanup(
	tx: Pick<Transaction, "insert">,
	projectId: string,
): Promise<void> {
	const startedAt = new Date();
	const values = {
		startedAt,
		before: null,
		step: null,
		position: null,
		runAfter: new Date(
			startedAt.getTime() + REQUEST_LOGS_SETTLE_SECONDS * 1000,
		),
		rows: 0,
		lastError: null,
		completedAt: null,
		waitingWork: false,
	};
	await tx
		.insert(tables.projectRequestLogsCleanup)
		.values({ projectId, ...values })
		.onConflictDoUpdate({
			target: tables.projectRequestLogsCleanup.projectId,
			set: values,
		});
}

/** Starts the deletion over, for example after a restored backup. */
export async function restartRequestLogsCleanup(
	projectId: string,
): Promise<void> {
	await db.transaction(async (tx) => {
		const [project] = await tx
			.select({ requestLogs: tables.project.requestLogs })
			.from(tables.project)
			.where(
				and(
					eq(tables.project.id, projectId),
					ne(tables.project.status, ProjectStatus.DELETED),
				),
			)
			.for("update");
		if (!project) {
			throw new HTTPException(404, { message: "Project not found" });
		}
		if (project.requestLogs !== RequestLogs.OFF) {
			throw new HTTPException(409, {
				message:
					"The request logs of this project are on, so there is nothing to delete",
			});
		}
		await startCleanup(tx, projectId);
	});
}

function cleanupStatus(
	cleanup: typeof tables.projectRequestLogsCleanup.$inferSelect,
) {
	const { completedAt, lastError, rows, startedAt, step } = cleanup;
	const status = completedAt
		? ("completed" as const)
		: step === null || step === "billing"
			? ("waiting" as const)
			: ("running" as const);
	return { status, startedAt, completedAt, rows, lastError };
}

export async function readRequestLogSetting(projectId: string) {
	const [project, changes, available, analytics, cleanup] = await Promise.all([
		db.query.project.findFirst({
			where: {
				id: { eq: projectId },
				status: { ne: ProjectStatus.DELETED },
			},
			columns: { requestLogs: true },
		}),
		db.query.projectRequestLogsChange.findMany({
			where: { projectId: { eq: projectId } },
			columns: { id: true, createdAt: true, oldValue: true, newValue: true },
			with: { user: { columns: { id: true, name: true } } },
			orderBy: { createdAt: "desc", id: "desc" },
			limit: MAX_CHANGES,
		}),
		canTurnRequestLogsOff(),
		analyticsInUse(projectId),
		db.query.projectRequestLogsCleanup.findFirst({
			where: { projectId: { eq: projectId } },
		}),
	]);
	if (!project) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	const appliesAt = changes[0]
		? changes[0].createdAt.getTime() + REQUEST_LOGS_CHANGE_SECONDS * 1000
		: 0;
	return {
		requestLogs: project.requestLogs,
		available,
		analyticsInUse: analytics,
		appliesAt: appliesAt > Date.now() ? new Date(appliesAt) : null,
		changes,
		cleanup: cleanup ? cleanupStatus(cleanup) : null,
	};
}

/**
 * Changes the setting and records who changed it, both or neither. Turning
 * request logs off also turns off web and product analytics, if confirmed, and
 * starts the deletion of what is stored.
 */
export async function changeRequestLogSetting(change: {
	projectId: string;
	userId: string;
	requestLogs: RequestLogs;
	turnOffAnalytics: boolean;
}): Promise<void> {
	const { projectId, userId, requestLogs } = change;
	const off = requestLogs === RequestLogs.OFF;
	if (off && !(await canTurnRequestLogsOff())) {
		throw new HTTPException(409, {
			message: "Request logs cannot be turned off on this installation yet",
		});
	}
	const turnedOff = await db.transaction(async (tx) => {
		if (off) {
			await lockProductAnalytics(tx, projectId);
		}
		const [project] = await tx
			.select({ requestLogs: tables.project.requestLogs })
			.from(tables.project)
			.where(
				and(
					eq(tables.project.id, projectId),
					ne(tables.project.status, ProjectStatus.DELETED),
				),
			)
			.for("update");
		if (!project) {
			throw new HTTPException(404, { message: "Project not found" });
		}
		if (project.requestLogs === requestLogs) {
			return false;
		}
		const analytics = off ? await analyticsInUse(projectId, tx) : [];
		if (analytics.length > 0) {
			if (!change.turnOffAnalytics) {
				throw new HTTPException(409, {
					message: analyticsInUseMessage(analytics),
				});
			}
			await turnOffAnalytics(tx, projectId);
		}
		await tx
			.update(tables.project)
			.set({ requestLogs })
			.where(eq(tables.project.id, projectId));
		await tx.insert(tables.projectRequestLogsChange).values({
			projectId,
			userId,
			oldValue: project.requestLogs,
			newValue: requestLogs,
		});
		if (off) {
			await startCleanup(tx, projectId);
		} else {
			// What is stored from now on stays.
			await tx
				.update(tables.projectRequestLogsCleanup)
				.set({ before: new Date() })
				.where(
					and(
						eq(tables.projectRequestLogsCleanup.projectId, projectId),
						isNull(tables.projectRequestLogsCleanup.completedAt),
					),
				);
		}
		return analytics.length > 0;
	});
	if (turnedOff) {
		await invalidateSWRCache(webAnalyticsSiteCacheKey(projectId));
		await invalidateSWRCache(analyticsCorrelationCacheKey(projectId));
	}
}
