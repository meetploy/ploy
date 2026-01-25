export type TimeRange =
	| "30s"
	| "1m"
	| "2m"
	| "5m"
	| "30m"
	| "1h"
	| "4h"
	| "6h"
	| "12h"
	| "24h"
	| "7d"
	| "30d";

const TIME_RANGE_MAP: Record<TimeRange, number> = {
	"30s": 30 * 1000,
	"1m": 1 * 60 * 1000,
	"2m": 2 * 60 * 1000,
	"5m": 5 * 60 * 1000,
	"30m": 30 * 60 * 1000,
	"1h": 1 * 60 * 60 * 1000,
	"4h": 4 * 60 * 60 * 1000,
	"6h": 6 * 60 * 60 * 1000,
	"12h": 12 * 60 * 60 * 1000,
	"24h": 24 * 60 * 60 * 1000,
	"7d": 7 * 24 * 60 * 60 * 1000,
	"30d": 30 * 24 * 60 * 60 * 1000,
};

export function getTimeThreshold(
	timeRange: string,
	now: Date = new Date(),
): Date | undefined {
	const timeMs = TIME_RANGE_MAP[timeRange as TimeRange];
	if (!timeMs) {
		return undefined;
	}
	return new Date(now.getTime() - timeMs);
}

/**
 * Generate all hourly buckets for a given time range.
 * Returns timestamps aligned to the start of each hour.
 */
export function generateHourlyBuckets(
	timeRange: string,
	now: Date = new Date(),
): string[] {
	const timeMs = TIME_RANGE_MAP[timeRange as TimeRange];
	if (!timeMs) {
		return [];
	}

	const buckets: string[] = [];
	const endTime = new Date(now);
	// Align to start of current hour
	endTime.setMinutes(0, 0, 0);

	const startTime = new Date(endTime.getTime() - timeMs);
	const endTimeMs = endTime.getTime();

	// Generate hourly buckets from start to end
	let currentMs = startTime.getTime();
	const hourMs = 60 * 60 * 1000;

	while (currentMs <= endTimeMs) {
		buckets.push(new Date(currentMs).toISOString());
		currentMs += hourMs;
	}

	return buckets;
}

/**
 * Fill a time series with zeros for missing buckets.
 * Takes existing data points and fills gaps with zero values.
 */
export function fillTimeSeriesWithZeros(
	buckets: string[],
	data: Map<string, { timestamp: string; value: number }>,
): { timestamp: string; value: number }[] {
	return buckets.map((timestamp) => {
		const existing = data.get(timestamp);
		return existing || { timestamp, value: 0 };
	});
}
