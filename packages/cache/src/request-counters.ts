import { randomUUID } from "node:crypto";

import { requestCounterRedisClient, streamsRedisClient } from "./redis.js";

import type { CountedFailure, WorkerInvocationKind } from "@meetploy/shared";

const HOUR_MS = 3_600_000;
const NS_PER_MS = 1_000_000;

export const REQUEST_COUNTER_OPEN_KEY = "request_counters:open";
export const REQUEST_COUNTER_PENDING_KEY = "request_counters:pending";
const SEQUENCE_KEY = "request_counters:sequence";

export const requestCounterBatchKey = (batchId: string) =>
	`request_counters:batch:${batchId}`;

export const REQUEST_COUNTS = [
	"requests",
	"cpuTimeNs",
	"requestBytes",
	"responseBytes",
	"informationalResponses",
	"successResponses",
	"redirectResponses",
	"clientErrorResponses",
	"serverErrorResponses",
	"otherResponses",
	"platformDependencyFailures",
	"platformRuntimeFailures",
	"applicationInputFailures",
	"applicationExceptionFailures",
	"applicationResponseFailures",
	"unknownFailures",
] as const;

export type RequestCount = (typeof REQUEST_COUNTS)[number];

export interface CountedRequest {
	deploymentId: string;
	/** Who pays if the deployment is gone before the request is billed. */
	organizationId: string;
	kind: WorkerInvocationKind;
	/** Only the full hour is kept. */
	startedAt: Date;
	statusCode?: number;
	/** Why it failed, also if it broke off after its status was sent. */
	failure?: CountedFailure;
	cpuTimeMs?: number;
	requestBytes?: number;
	responseBytes?: number;
}

export interface RequestCounterRow extends Record<RequestCount, bigint> {
	deploymentId: string;
	organizationId: string;
	periodStart: Date;
	kind: WorkerInvocationKind;
}

/**
 * How many counters may be open at once, about 20 MB. Redis is shared, so they
 * must not be able to fill it while nobody stores them. A deployment needs up
 * to 16 per hour and kind of call.
 */
export const MAX_OPEN_REQUEST_COUNTERS = 100_000;

// Counts a request completely or not at all. The counters have no expiry, so a
// full Redis with the policy volatile-lru never drops them.
const COUNT_SCRIPT = `
if redis.call("HLEN", KEYS[1]) >= tonumber(ARGV[1]) then
	for i = 2, #ARGV, 2 do
		if redis.call("HEXISTS", KEYS[1], ARGV[i]) == 0 then
			return 0
		end
	end
end
for i = 2, #ARGV, 2 do
	redis.call("HINCRBY", KEYS[1], ARGV[i], ARGV[i + 1])
end
return 1`;

// One batch at a time, or they would pile up while Postgres is down. The
// sequence makes a second run of the same call, after a lost answer, close the
// counters under a new name.
const CLOSE_SCRIPT = `
if redis.call("SCARD", KEYS[2]) == 0 and redis.call("EXISTS", KEYS[1]) == 1 then
	local id = ARGV[1] .. ":" .. redis.call("INCR", KEYS[3])
	redis.call("RENAME", KEYS[1], ARGV[2] .. id)
	redis.call("SADD", KEYS[2], id)
end
return redis.call("SMEMBERS", KEYS[2])`;

function responseClass(statusCode: number | undefined): RequestCount {
	switch (Math.floor((statusCode ?? 0) / 100)) {
		case 1:
			return "informationalResponses";
		case 2:
			return "successResponses";
		case 3:
			return "redirectResponses";
		case 4:
			return "clientErrorResponses";
		case 5:
			return "serverErrorResponses";
		default:
			return "otherResponses";
	}
}

const FAILURE_COUNTS: Record<CountedFailure, RequestCount> = {
	platform_dependency: "platformDependencyFailures",
	platform_runtime: "platformRuntimeFailures",
	application_input: "applicationInputFailures",
	application_exception: "applicationExceptionFailures",
	application_response: "applicationResponseFailures",
	unknown: "unknownFailures",
};

const cpuTimeNs = (cpuTimeMs: number | undefined) =>
	Math.round((cpuTimeMs ?? 0) * NS_PER_MS);

const isCountable = (value: number) =>
	Number.isSafeInteger(value) && value >= 0;

/**
 * The request with every value that cannot be added left out, which counts it
 * as 0, and the names of those values. A start that is no time becomes now.
 */
export function countableRequest(request: CountedRequest): {
	request: CountedRequest;
	invalid: string[];
} {
	const invalid = (
		[
			["cpuTimeMs", isCountable(cpuTimeNs(request.cpuTimeMs))],
			["requestBytes", isCountable(request.requestBytes ?? 0)],
			["responseBytes", isCountable(request.responseBytes ?? 0)],
			["startedAt", !Number.isNaN(request.startedAt.getTime())],
		] as const
	)
		.filter(([, valid]) => !valid)
		.map(([name]) => name);
	return {
		request: {
			...request,
			...Object.fromEntries(invalid.map((name) => [name, undefined])),
			startedAt: invalid.includes("startedAt") ? new Date() : request.startedAt,
		},
		invalid,
	};
}

/**
 * Counts a request for billing without storing anything about it. Throws a
 * RangeError for a value it cannot add; see {@link countableRequest}.
 *
 * Must never be repeated for the same request, also not after an error: the
 * request may have been counted before the error. Nothing can tell a repeat
 * apart, because no trace of a single request is kept.
 */
export async function countRequest(request: CountedRequest): Promise<void> {
	const statusCount = responseClass(request.statusCode);
	const failure =
		request.failure ??
		(statusCount === "serverErrorResponses" ? "unknown" : undefined);
	const counts: [RequestCount, number][] = [
		["requests", 1],
		["cpuTimeNs", cpuTimeNs(request.cpuTimeMs)],
		["requestBytes", request.requestBytes ?? 0],
		["responseBytes", request.responseBytes ?? 0],
		[statusCount, 1],
		...(failure
			? [[FAILURE_COUNTS[failure], 1] as [RequestCount, number]]
			: []),
	];
	// Redis would stop in the middle of the script at a value it cannot add.
	for (const [name, value] of counts) {
		if (!isCountable(value)) {
			throw new RangeError(`Cannot count ${name} of ${value}`);
		}
	}

	const hour = Math.floor(request.startedAt.getTime() / HOUR_MS);
	if (!Number.isSafeInteger(hour)) {
		throw new RangeError("Cannot count a request without a valid start");
	}
	const group = [
		request.deploymentId,
		request.organizationId,
		hour,
		request.kind,
	];
	const counted = await requestCounterRedisClient.eval(
		COUNT_SCRIPT,
		1,
		REQUEST_COUNTER_OPEN_KEY,
		MAX_OPEN_REQUEST_COUNTERS,
		...counts
			.filter(([, value]) => value > 0)
			.flatMap(([name, value]) => [JSON.stringify([...group, name]), value]),
	);
	if (counted !== 1) {
		throw new Error("Too many request counters are waiting to be stored");
	}
}

/**
 * Closes the open counters, so that nothing is added to them anymore, unless a
 * closed batch is still waiting. Returns the ids of the closed batches that
 * were not discarded yet.
 */
export async function closeRequestCounters(): Promise<string[]> {
	return (await streamsRedisClient.eval(
		CLOSE_SCRIPT,
		3,
		REQUEST_COUNTER_OPEN_KEY,
		REQUEST_COUNTER_PENDING_KEY,
		SEQUENCE_KEY,
		randomUUID(),
		requestCounterBatchKey(""),
	)) as string[];
}

export async function getPendingRequestCounterBatches(): Promise<string[]> {
	return await streamsRedisClient.smembers(REQUEST_COUNTER_PENDING_KEY);
}

/** The rows of a closed batch; none if it was discarded. */
export async function readRequestCounterBatch(
	batchId: string,
): Promise<RequestCounterRow[]> {
	const fields = await streamsRedisClient.hgetall(
		requestCounterBatchKey(batchId),
	);
	const rows = new Map<string, RequestCounterRow>();
	for (const [field, value] of Object.entries(fields)) {
		const [deploymentId, organizationId, hour, kind, name] = JSON.parse(
			field,
		) as [string, string, number, WorkerInvocationKind, RequestCount];
		const key = JSON.stringify([deploymentId, organizationId, hour, kind]);
		let row = rows.get(key);
		if (!row) {
			row = {
				deploymentId,
				organizationId,
				periodStart: new Date(hour * HOUR_MS),
				kind,
				...(Object.fromEntries(
					REQUEST_COUNTS.map((count) => [count, 0n]),
				) as Record<RequestCount, bigint>),
			};
			rows.set(key, row);
		}
		row[name] = BigInt(value);
	}
	return [...rows.values()];
}

export async function discardRequestCounterBatch(
	batchId: string,
): Promise<void> {
	const results = await streamsRedisClient
		.multi()
		.del(requestCounterBatchKey(batchId))
		.srem(REQUEST_COUNTER_PENDING_KEY, batchId)
		.exec();
	const error = results?.find(([failure]) => failure)?.[0];
	if (!results || error) {
		throw error ?? new Error("Could not discard a request counter batch");
	}
}
