import { insertBuildLog } from "@meetploy/clickhouse";
import { db, shortid } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { BuildLogLevel } from "@meetploy/db";

export function addLogEntry(
	deploymentId: string,
	level: BuildLogLevel,
	message: string,
	command?: string,
): void {
	void (async () => {
		const deployment = await db.query.deployment.findFirst({
			where: { id: deploymentId },
			with: {
				project: {
					columns: {
						id: true,
						organizationId: true,
					},
				},
			},
		});

		await insertBuildLog({
			id: shortid(),
			deploymentId,
			projectId: deployment?.project?.id ?? null,
			organizationId: deployment?.project?.organizationId ?? null,
			level,
			message: { message },
			command: command ?? null,
			createdAt: new Date().toISOString(),
		});
	})().catch((error: unknown) => {
		logger.error(
			"Failed to write build log to ClickHouse",
			error instanceof Error ? error : new Error(String(error)),
		);
	});
}
