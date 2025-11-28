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
} as const;

export function calculateRequestLogCost(cpuTimeMs: number): Decimal {
	const cpuCost = PRICING.REQUEST_LOG.CPU_TIME_RATE.mul(cpuTimeMs);
	return PRICING.REQUEST_LOG.BASE_PRICE.plus(cpuCost);
}

export function calculateLiveLogCost(): Decimal {
	return PRICING.LIVE_LOG.BASE_PRICE;
}

export type { Decimal };
