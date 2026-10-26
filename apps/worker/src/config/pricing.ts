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
	// DB pricing: ~$0.001 per million reads, ~$1 per million writes
	DB: {
		ROWS_READ_RATE: new Decimal("0.000000001"), // $0.001 / 1,000,000
		ROWS_WRITTEN_RATE: new Decimal("0.000001"), // $1 / 1,000,000
	},
} as const;

export function calculateRequestLogCost(cpuTimeMs: number): Decimal {
	const cpuCost = PRICING.REQUEST_LOG.CPU_TIME_RATE.mul(cpuTimeMs);
	return PRICING.REQUEST_LOG.BASE_PRICE.plus(cpuCost);
}

/**
 * A workflow step's invocation pays for its CPU time only; the execution is
 * billed once when it is triggered.
 */
export function calculateWorkflowInvocationCost(cpuTimeMs: number): Decimal {
	return PRICING.REQUEST_LOG.CPU_TIME_RATE.mul(cpuTimeMs);
}

export function calculateLiveLogCost(): Decimal {
	return PRICING.LIVE_LOG.BASE_PRICE;
}

export function calculateDBCost(
	rowsRead: number,
	rowsWritten: number,
): Decimal {
	const readCost = PRICING.DB.ROWS_READ_RATE.mul(rowsRead);
	const writeCost = PRICING.DB.ROWS_WRITTEN_RATE.mul(rowsWritten);
	return readCost.plus(writeCost);
}

export type { Decimal };
