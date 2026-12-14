import { Decimal } from "decimal.js";

import { dbUsagePrice } from "@meetploy/shared";

Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

export const PRICING = {
	REQUEST_LOG: {
		BASE_PRICE: new Decimal("0.0001"),
		CPU_TIME_RATE: new Decimal("0.00001"),
	},
	LIVE_LOG: {
		BASE_PRICE: new Decimal("0.00005"),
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
	return new Decimal(dbUsagePrice(rowsRead, rowsWritten));
}

export type { Decimal };
