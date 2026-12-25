import { Decimal } from "decimal.js";

import { dbUsagePrice } from "@meetploy/shared";

import type { WorkerInvocationKind } from "@meetploy/shared";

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

export const NS_PER_MS = 1_000_000;

/**
 * What the same requests cost one by one. Both prices are linear and neither is
 * rounded, so the sum over all of them can be calculated at once.
 */
export function calculateCountedRequestsCost(
	kind: WorkerInvocationKind,
	requests: bigint,
	cpuTimeNs: bigint,
): Decimal {
	const cpuCost = PRICING.REQUEST_LOG.CPU_TIME_RATE.mul(
		new Decimal(cpuTimeNs.toString()).div(NS_PER_MS),
	);
	return kind === "workflow"
		? cpuCost
		: PRICING.REQUEST_LOG.BASE_PRICE.mul(requests.toString()).plus(cpuCost);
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
