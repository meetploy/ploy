import { db, eq, inArray, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

const BATCH_SIZE = 1000;

interface DbUsageLogMetadata {
	queryHash?: string;
	queryText?: string;
	queryType?: string;
	durationMs?: number;
}

interface AggregateKey {
	databaseId: string;
	queryHash: string;
	periodStart: string;
}

interface AggregateValue {
	queryText: string;
	queryType: string;
	totalCalls: number;
	totalDurationMs: number;
	maxDurationMs: number;
	totalRowsRead: number;
	totalRowsWritten: number;
}

function getHourStart(date: Date): Date {
	const hourStart = new Date(date);
	hourStart.setMinutes(0, 0, 0);
	return hourStart;
}

export async function processInsightsAggregationJob(): Promise<void> {
	let hasMore = true;
	let totalProcessed = 0;

	while (hasMore) {
		const logsWithInsights = await db.query.dbUsageLog.findMany({
			where: {
				processedAt: { isNull: true },
			},
			limit: BATCH_SIZE,
		});

		if (logsWithInsights.length === 0) {
			hasMore = false;
			break;
		}

		const aggregates = new Map<string, AggregateValue>();
		const logIds: string[] = [];

		for (const log of logsWithInsights) {
			logIds.push(log.id);
			const metadata = log.metadata as DbUsageLogMetadata | null;

			if (metadata?.queryHash && metadata?.queryText) {
				const periodStart = getHourStart(log.createdAt);
				const key = JSON.stringify({
					databaseId: log.databaseId,
					queryHash: metadata.queryHash,
					periodStart: periodStart.toISOString(),
				} as AggregateKey);

				const existing = aggregates.get(key);
				const durationMs = metadata.durationMs || 0;

				if (existing) {
					existing.totalCalls += 1;
					existing.totalDurationMs += durationMs;
					existing.maxDurationMs = Math.max(existing.maxDurationMs, durationMs);
					existing.totalRowsRead += log.rowsRead;
					existing.totalRowsWritten += log.rowsWritten;
				} else {
					aggregates.set(key, {
						queryText: metadata.queryText,
						queryType: metadata.queryType || "OTHER",
						totalCalls: 1,
						totalDurationMs: durationMs,
						maxDurationMs: durationMs,
						totalRowsRead: log.rowsRead,
						totalRowsWritten: log.rowsWritten,
					});
				}
			}
		}

		if (aggregates.size > 0) {
			await db.transaction(async (tx) => {
				for (const [keyStr, value] of aggregates) {
					const key = JSON.parse(keyStr) as AggregateKey;
					const periodStartDate = new Date(key.periodStart);

					const existing = await tx.query.queryInsightsAggregate.findFirst({
						where: {
							databaseId: { eq: key.databaseId },
							queryHash: { eq: key.queryHash },
							periodType: { eq: "hour" },
							periodStart: { eq: periodStartDate },
						},
					});

					if (existing) {
						const newTotalCalls = existing.totalCalls + value.totalCalls;
						const newTotalDurationMs =
							existing.totalDurationMs + value.totalDurationMs;

						await tx
							.update(tables.queryInsightsAggregate)
							.set({
								totalCalls: newTotalCalls,
								totalDurationMs: newTotalDurationMs,
								avgDurationMs:
									newTotalCalls > 0 ? newTotalDurationMs / newTotalCalls : 0,
								maxDurationMs: Math.max(
									existing.maxDurationMs,
									value.maxDurationMs,
								),
								totalRowsRead: existing.totalRowsRead + value.totalRowsRead,
								totalRowsWritten:
									existing.totalRowsWritten + value.totalRowsWritten,
							})
							.where(eq(tables.queryInsightsAggregate.id, existing.id));
					} else {
						await tx.insert(tables.queryInsightsAggregate).values({
							databaseId: key.databaseId,
							queryHash: key.queryHash,
							queryText: value.queryText,
							queryType: value.queryType,
							periodStart: periodStartDate,
							periodType: "hour",
							totalCalls: value.totalCalls,
							totalDurationMs: value.totalDurationMs,
							avgDurationMs:
								value.totalCalls > 0
									? value.totalDurationMs / value.totalCalls
									: 0,
							maxDurationMs: value.maxDurationMs,
							totalRowsRead: value.totalRowsRead,
							totalRowsWritten: value.totalRowsWritten,
						});
					}
				}

				const now = new Date();
				if (logIds.length > 0) {
					await tx
						.update(tables.dbUsageLog)
						.set({ processedAt: now })
						.where(inArray(tables.dbUsageLog.id, logIds));
				}
			});
		} else {
			const now = new Date();
			if (logIds.length > 0) {
				await db
					.update(tables.dbUsageLog)
					.set({ processedAt: now })
					.where(inArray(tables.dbUsageLog.id, logIds));
			}
		}

		totalProcessed += logsWithInsights.length;

		if (logsWithInsights.length < BATCH_SIZE) {
			hasMore = false;
		}
	}

	if (totalProcessed > 0) {
		logger.info("Insights aggregation job completed", {
			logsProcessed: totalProcessed,
		});
	}
}
