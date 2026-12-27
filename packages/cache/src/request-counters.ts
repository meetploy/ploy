import { randomUUID } from "node:crypto";

import { streamsRedisClient } from "./redis.js";

import type { WorkerInvocationKind } from "@meetploy/shared";

const HOUR_MS = 3_600_000;
const NS_PER_MS = 1_000_000;

export const REQUEST_COUNTER_OPEN_KEY = "request_counters:open";
export const REQUEST_COUNTER_PENDING_KEY = "request_counters:pending";
const SEQUENCE_KEY = "request_counters:sequence";

export const requestCounterSeenKey = (id: string) =>
	`request_counters:seen:${id}`;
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
] as const;

export type RequestCount = (typeof REQUEST_COUNTS)[number];

export interface CountedRequest {
	/**
	 * Random and unrelated to the caller or the time. The same id is counted
	 * once, however often it is delivered.
	 */
	id: string;
	deploymentId: string;
	/** Who pays if the deployment is gone before the request is billed. */
	organizationId: string;
	kind: WorkerInvocationKind;
	/** Only the full hour is kept. */
	startedAt: Date;
	statusCode?: number;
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

// The id is remembered and the request is counted in one step, so neither can
// happen without the other. The id expires on the second full hour from now,
// after one to two hours, so its expiry does not tell when it was seen.
const COUNT_SCRIPT = `
local hour = math.floor(tonumber(redis.call("TIME")[1]) / 3600)
if not redis.call("SET", KEYS[1], "1", "NX", "EXAT", (hour + 2) * 3600) then
	return 0
end
for i = 1, #ARGV, 2 do
	redis.call("HINCRBY", KEYS[2], ARGV[i], ARGV[i + 1])
end
return 1`;

// The sequence makes a second run of the same call, after a lost answer, close
// the counters under a new name.
const CLOSE_SCRIPT = `
if redis.call("EXISTS", KEYS[1]) == 1 then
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

/**
 * Counts a request for billing without storing anything about it. Returns false
 * if the id was counted before.
 */
export async function countRequest(request: CountedRequest): Promise<boolean> {
	const counts: [RequestCount, number][] = [
		["requests", 1],
		["cpuTimeNs", Math.round((request.cpuTimeMs ?? 0) * NS_PER_MS)],
		["requestBytes", request.requestBytes ?? 0],
		["responseBytes", request.responseBytes ?? 0],
		[responseClass(request.statusCode), 1],
	];
	// Redis would stop in the middle of the script at a value it cannot add.
	for (const [name, value] of counts) {
		if (!Number.isSafeInteger(value) || value < 0) {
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
	const counted = await streamsRedisClient.eval(
		COUNT_SCRIPT,
		2,
		requestCounterSeenKey(request.id),
		REQUEST_COUNTER_OPEN_KEY,
		...counts
			.filter(([, value]) => value > 0)
			.flatMap(([name, value]) => [JSON.stringify([...group, name]), value]),
	);
	return counted === 1;
}

/**
 * Closes the open counters, so that nothing is added to them anymore, and
 * returns the ids of all closed batches that were not discarded yet.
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
