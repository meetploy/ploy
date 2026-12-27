import { publishAIUsage } from "@meetploy/cache";
import {
	InternalUsageKind,
	LiveLogKind,
	LiveLogLevel,
	withStatementTimeout,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type { AIUsageEvent } from "@meetploy/shared";

export async function persistAIUsage(event: AIUsageEvent): Promise<void> {
	await withStatementTimeout(10_000, async (tx) => {
		const metadata = {
			requestId: event.id,
			deploymentId: event.deploymentId,
			tenantId: event.tenantId,
			taskId: event.taskId,
			grantId: event.grantId,
			route: event.route,
			method: event.method,
			attribution: event.attribution,
			attributionDropped: event.attributionDropped,
			status: event.status,
			provider: event.provider,
			durationMs: event.durationMs,
			outcome: event.outcome,
			meteringOutcome: event.meteringOutcome,
			costStatus: event.costStatus,
			finalUsageMissing: event.finalUsageMissing,
		};
		const inserted = await tx
			.insert(tables.internalUsageLog)
			.values({
				id: event.id,
				createdAt: new Date(event.createdAt),
				organizationId: event.organizationId,
				projectId: event.projectId,
				userId: null,
				kind: InternalUsageKind.AI_GATEWAY,
				model: event.model,
				inputTokens: event.inputTokens,
				outputTokens: event.outputTokens,
				price: event.cost,
				processedAt: new Date(),
				metadata,
			})
			.onConflictDoNothing()
			.returning({ id: tables.internalUsageLog.id });
		if (inserted.length && event.deploymentId) {
			await tx
				.insert(tables.liveLog)
				.values({
					id: event.id,
					createdAt: new Date(event.createdAt),
					deploymentId: event.deploymentId,
					requestUrl: `/ai${event.route}`,
					level: LiveLogLevel.INFO,
					kind: LiveLogKind.AI,
					message: {
						payload: {
							type: "ai-request",
							method: event.method,
							path: event.route,
							status: event.status,
						},
					},
					metadata: {
						...metadata,
						organizationId: event.organizationId,
						projectId: event.projectId,
						model: event.model,
						inputTokens: event.inputTokens,
						outputTokens: event.outputTokens,
					},
					price: null,
					processedAt: new Date(),
				})
				.onConflictDoNothing();
		}
	});
}

export async function recordAIUsage(event: AIUsageEvent): Promise<void> {
	if (event.meteringOutcome !== "priced" || event.finalUsageMissing) {
		logger.warn("AI usage metering incomplete", {
			requestId: event.id,
			meteringOutcome: event.meteringOutcome,
			finalUsageMissing: event.finalUsageMissing,
		});
	}
	try {
		await publishAIUsage(event);
	} catch {
		logger.warn("AI usage queue unavailable; attempting database persistence", {
			requestId: event.id,
		});
		try {
			await persistAIUsage(event);
		} catch {
			logger.error("AI usage persistence failed", { requestId: event.id });
		}
	}
}
