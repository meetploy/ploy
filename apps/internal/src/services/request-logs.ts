import {
	countableRequest,
	countRequest,
	type CountedRequest,
} from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import {
	resolveDeploymentRequestLogs,
	resolveHostRequestLogs,
	type RequestLogsScope,
} from "./deployment-resolver.js";

/**
 * The deployment an ingested event belongs to and whether its project keeps
 * request logs, or undefined if the host serves no deployment.
 *
 * The handler has just resolved the same host, so this normally reads the
 * cached result of that lookup and adds no database query.
 */
export async function resolveIngestScope(event: {
	host: string;
	deploymentId?: string;
	projectId?: string;
}): Promise<RequestLogsScope | undefined> {
	const { deploymentId, projectId } = event;
	if (!deploymentId) {
		return await resolveHostRequestLogs(event.host);
	}
	if (projectId) {
		const host = await resolveHostRequestLogs(event.host).catch(
			() => undefined,
		);
		// The host may belong to another project by now.
		if (host?.projectId === projectId) {
			return { ...host, deploymentId };
		}
	}
	return await resolveDeploymentRequestLogs(deploymentId);
}

/**
 * Whether a service call must not name its caller, because request logs of the
 * calling project are off.
 */
export async function hidesCaller(
	callerDeploymentId: string | undefined,
): Promise<boolean> {
	return (
		callerDeploymentId !== undefined &&
		!(await resolveDeploymentRequestLogs(callerDeploymentId)).keepsRequestLogs
	);
}

/**
 * Counts a request without storing anything about it. A value that cannot be
 * added counts as 0, so that the request itself is still billed.
 */
export async function countAnonymousRequest(
	received: CountedRequest,
): Promise<void> {
	const { request, invalid } = countableRequest(received);
	if (invalid.length > 0) {
		// Names no project: the time of this line is the time of the request.
		logger.warn("Counted a request without its unusable values", {
			values: invalid,
		});
	}
	await countRequest(request);
}
