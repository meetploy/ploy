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
