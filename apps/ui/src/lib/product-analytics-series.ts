import type { AnalyticsWindow, ProductOverview } from "./product-analytics";

export function productAnalyticsSeries(
	window: AnalyticsWindow,
	points: ProductOverview["timeSeries"],
): ProductOverview["timeSeries"] {
	const start = Date.parse(window.start);
	const end = Date.parse(window.end);
	if (
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		start >= end ||
		end - start > 30 * 86400000
	) {
		return [];
	}
	const byHour = new Map(points.map((point) => [point.timestamp, point]));
	const result: ProductOverview["timeSeries"] = [];
	for (
		let hour = Math.floor(start / 3600000) * 3600000;
		hour < end;
		hour += 3600000
	) {
		const timestamp = new Date(hour).toISOString();
		result.push(
			byHour.get(timestamp) ?? {
				timestamp,
				events: 0,
				anonymousActors: 0,
				identifiedActors: 0,
				verifiedActors: 0,
			},
		);
	}
	return result;
}
