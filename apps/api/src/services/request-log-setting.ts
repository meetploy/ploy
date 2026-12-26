import { HTTPException } from "hono/http-exception";

import { invalidateSWRCache } from "@meetploy/cache";
import {
	and,
	db,
	eq,
	ne,
	ProjectStatus,
	RequestLogs,
	tables,
} from "@meetploy/db";
import {
	REQUEST_LOGS_CHANGE_SECONDS,
	REQUEST_LOGS_SETTING_ID,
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

export async function readRequestLogSetting(projectId: string) {
	const [project, changes, available, analytics] = await Promise.all([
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
	};
}

/**
 * Changes the setting and records who changed it, both or neither. Turning
 * request logs off also turns off web and product analytics, if confirmed.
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
			// Lets rows that refer to the project be stored in the meantime.
			.for("no key update");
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
		return analytics.length > 0;
	});
	if (turnedOff) {
		await invalidateSWRCache(webAnalyticsSiteCacheKey(projectId));
		await invalidateSWRCache(analyticsCorrelationCacheKey(projectId));
	}
}
