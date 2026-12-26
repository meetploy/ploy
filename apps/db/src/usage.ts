import { createHash, randomUUID } from "node:crypto";

import { publishDbUsageLogEntry } from "@meetploy/cache";
import { logger, requestLogMode } from "@meetploy/logger";
import { dbUsagePrice, fullHour } from "@meetploy/shared";

// Query insights sampling rate (0.0 to 1.0, default 1.0 = 100%)
const QUERY_INSIGHTS_SAMPLE_RATE = parseFloat(
	process.env.QUERY_INSIGHTS_SAMPLE_RATE || "1.0",
);
const MAX_QUERY_TEXT_LENGTH = 2000;

const LITERAL_OR_COMMENT = /'[^']*'|"[^"]*"|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

// Also 0x1F and 1e5, which are kept in the statements of other projects.
const NUMBER = /\b\d\w*(\.\w+)?\b/g;

/**
 * Apps and their libraries put request data into comments, such as a route or
 * a trace id. A quote in one would also shift which text counts as a literal.
 */
function withoutComments(query: string): string {
	return query.replace(LITERAL_OR_COMMENT, (match) =>
		/^['"]/.test(match) ? match : " ",
	);
}

function normalizeQuery(query: string, anonymous: boolean): string {
	let normalized = (anonymous ? withoutComments(query) : query)
		.replace(/'[^']*'/g, "?")
		.replace(/"[^"]*"/g, "?")
		.replace(anonymous ? NUMBER : /\b\d+(\.\d+)?\b/g, "?")
		.replace(/\s+/g, " ")
		.trim();

	if (normalized.length > MAX_QUERY_TEXT_LENGTH) {
		normalized = normalized.substring(0, MAX_QUERY_TEXT_LENGTH);
	}

	return normalized;
}

function hashQuery(normalizedQuery: string): string {
	return createHash("sha256")
		.update(normalizedQuery)
		.digest("hex")
		.slice(0, 16);
}

function shouldSampleQuery(): boolean {
	return Math.random() < QUERY_INSIGHTS_SAMPLE_RATE;
}

interface QueryInsightsData {
	query: string;
	durationMs: number;
	queryPlan?: string;
}

/**
 * Queues the usage of a call for billing and query insights. With request logs
 * off, the entry tells the full hour of the call.
 */
export function enqueueDBUsage(
	organizationId: string,
	databaseId: string,
	rowsRead: number,
	rowsWritten: number,
	metadata?: Record<string, unknown>,
	queryInsights?: QueryInsightsData,
): void {
	const anonymous = requestLogMode() !== "full";
	const now = new Date();
	const price = dbUsagePrice(rowsRead, rowsWritten);
	const enhancedMetadata: Record<string, unknown> = { ...metadata };

	if (queryInsights && shouldSampleQuery()) {
		const normalizedQuery = normalizeQuery(queryInsights.query, anonymous);
		enhancedMetadata.queryHash = hashQuery(normalizedQuery);
		enhancedMetadata.queryText = normalizedQuery;
		enhancedMetadata.durationMs = queryInsights.durationMs;
		if (queryInsights.queryPlan) {
			enhancedMetadata.queryPlan = queryInsights.queryPlan;
		}
	}

	void publishDbUsageLogEntry({
		id: randomUUID(),
		createdAt: (anonymous ? fullHour(now) : now).toISOString(),
		organizationId,
		databaseId,
		rowsRead,
		rowsWritten,
		price,
		metadata: enhancedMetadata,
		...(anonymous ? { anonymous } : {}),
	}).catch((error: unknown) => {
		logger.warn("Failed to enqueue DB usage log entry", {
			organizationId,
			databaseId,
			error: error instanceof Error ? error.message : String(error),
		});
	});
}
