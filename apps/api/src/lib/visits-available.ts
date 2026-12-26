import { HTTPException } from "hono/http-exception";

import { projectLogsOff } from "@meetploy/db/anonymous-rows";
import { REQUEST_LOGS_OFF_MESSAGE } from "@meetploy/shared";

import type { RequestLogs } from "@meetploy/db";

/**
 * Visitors and visits are not shown for a project with request logs off. What
 * was stored before is about to be deleted, so it is not shown either.
 */
export function assertVisitsAvailable(project: {
	requestLogs: RequestLogs;
}): void {
	if (projectLogsOff(project)) {
		throw new HTTPException(409, { message: REQUEST_LOGS_OFF_MESSAGE });
	}
}
