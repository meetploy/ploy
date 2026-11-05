import {
	cleanupRevenueFacts,
	processRevenueOutbox,
} from "@meetploy/tools/product-analytics-revenue";

export async function processProductAnalyticsRevenueJob(): Promise<void> {
	await processRevenueOutbox(100);
	await cleanupRevenueFacts(1000);
}
