import { Decimal } from "decimal.js";

Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

export const PRICING = {
	REQUEST_LOG: {
		BASE_PRICE: new Decimal("0.0001"),
		CPU_TIME_RATE: new Decimal("0.00001"),
	},
	LIVE_LOG: {
		BASE_PRICE: new Decimal("0.00005"),
	},
	// D1 pricing: ~$0.001 per million reads, ~$1 per million writes
	D1: {
		ROWS_READ_RATE: new Decimal("0.000000001"), // $0.001 / 1,000,000
		ROWS_WRITTEN_RATE: new Decimal("0.000001"), // $1 / 1,000,000
	},
	// Storage pricing: $0.05 per GB per month
	STORAGE: {
		PRICE_PER_GB: new Decimal("0.05"),
	},
} as const;

export function calculateRequestLogCost(cpuTimeMs: number): Decimal {
	const cpuCost = PRICING.REQUEST_LOG.CPU_TIME_RATE.mul(cpuTimeMs);
	return PRICING.REQUEST_LOG.BASE_PRICE.plus(cpuCost);
}

export function calculateLiveLogCost(): Decimal {
	return PRICING.LIVE_LOG.BASE_PRICE;
}

export function calculateD1Cost(
	rowsRead: number,
	rowsWritten: number,
): Decimal {
	const readCost = PRICING.D1.ROWS_READ_RATE.mul(rowsRead);
	const writeCost = PRICING.D1.ROWS_WRITTEN_RATE.mul(rowsWritten);
	return readCost.plus(writeCost);
}

const BYTES_PER_GB = 1024 * 1024 * 1024;

export function calculateStorageCost(bytes: number): Decimal {
	const gigabytes = new Decimal(bytes).div(BYTES_PER_GB);
	return gigabytes.mul(PRICING.STORAGE.PRICE_PER_GB);
}

export type { Decimal };
