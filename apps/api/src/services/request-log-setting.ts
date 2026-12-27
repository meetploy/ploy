import { HTTPException } from "hono/http-exception";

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
	resolveLogRetentionDays,
} from "@meetploy/shared";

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
	const [project, changes, available] = await Promise.all([
		db.query.project.findFirst({
			where: {
				id: { eq: projectId },
				status: { ne: ProjectStatus.DELETED },
			},
			columns: { requestLogs: true },
			with: {
				organization: { columns: { plan: true, logRetentionDays: true } },
			},
		}),
		db.query.projectRequestLogsChange.findMany({
			where: { projectId: { eq: projectId } },
			columns: { id: true, createdAt: true, oldValue: true, newValue: true },
			with: { user: { columns: { id: true, name: true } } },
			orderBy: { createdAt: "desc", id: "desc" },
			limit: MAX_CHANGES,
		}),
		canTurnRequestLogsOff(),
	]);
	if (!project?.organization) {
		throw new HTTPException(404, { message: "Project not found" });
	}
	const { plan, logRetentionDays } = project.organization;
	const appliesAt = changes[0]
		? changes[0].createdAt.getTime() + REQUEST_LOGS_CHANGE_SECONDS * 1000
		: 0;
	return {
		requestLogs: project.requestLogs,
		available,
		retentionDays: resolveLogRetentionDays(plan, logRetentionDays),
		appliesAt: appliesAt > Date.now() ? new Date(appliesAt) : null,
		changes,
	};
}

/** Changes the setting and records who changed it, both or neither. */
export async function changeRequestLogSetting(change: {
	projectId: string;
	userId: string;
	requestLogs: RequestLogs;
}): Promise<void> {
	const { projectId, userId, requestLogs } = change;
	if (requestLogs === RequestLogs.OFF && !(await canTurnRequestLogsOff())) {
		throw new HTTPException(409, {
			message: "Request logs cannot be turned off on this installation yet",
		});
	}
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
		if (project.requestLogs === requestLogs) {
			return;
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
	});
}
