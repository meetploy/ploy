import { publishAIUsage } from "@meetploy/cache";
import {
	InternalUsageKind,
	LiveLogKind,
	LiveLogLevel,
	withStatementTimeout,
	tables,
} from "@meetploy/db";
import { runProjectWork } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import { fullHour } from "@meetploy/shared";

import { insertAnonymousLiveLogs } from "./anonymous-live-log.js";

import type { AIUsageEvent } from "@meetploy/shared";

/**
 * Stores the usage of a request. With request logs off, its two rows have
 * nothing in common that leads from one to the other.
 */
export async function persistAIUsage(event: AIUsageEvent): Promise<void> {
	const { anonymous } = event;
	const createdAt = new Date(event.createdAt);
	const processedAt = anonymous ? fullHour(Date.now()) : new Date();
	await withStatementTimeout(10_000, async (tx) => {
		const metadata = {
			requestId: anonymous ? undefined : event.id,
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
				createdAt,
				organizationId: event.organizationId,
				projectId: event.projectId,
				userId: null,
				kind: InternalUsageKind.AI_GATEWAY,
				model: event.model,
				inputTokens: event.inputTokens,
				outputTokens: event.outputTokens,
				price: event.cost,
				processedAt,
				metadata,
			})
			.onConflictDoNothing()
			.returning({ id: tables.internalUsageLog.id });
		if (inserted.length && event.deploymentId) {
			const line = {
				deploymentId: event.deploymentId,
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
			};
			if (anonymous) {
				await insertAnonymousLiveLogs(tx, [{ ...line, timestamp: createdAt }]);
				return;
			}
			await tx
				.insert(tables.liveLog)
				.values({
					...line,
					id: event.id,
					createdAt,
					requestUrl: `/ai${event.route}`,
					processedAt,
				})
				.onConflictDoNothing();
		}
	});
}

export async function recordAIUsage(event: AIUsageEvent): Promise<void> {
	await runProjectWork(event.anonymous ?? false, () => record(event));
}

async function record(event: AIUsageEvent): Promise<void> {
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
