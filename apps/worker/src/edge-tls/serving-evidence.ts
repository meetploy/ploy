import { randomUUID, createHash } from "node:crypto";

import {
	isCompleteServingRound,
	servingIdentityKey,
	validateServingPolicy,
} from "./serving-readiness.js";

import type {
	GatewayServingIdentity,
	ServingPolicy,
	ServingRound,
	ServingRoundClaim,
} from "./serving-readiness.js";

export interface ServingEvidenceRedis {
	eval: (
		script: string,
		keyCount: number,
		...arguments_: (string | number)[]
	) => Promise<unknown>;
}

export type ServingClaim = ServingRoundClaim;

export interface ServingReceipt extends ServingClaim {
	ready: boolean;
	count: number;
	firstPassedAtMs: number | null;
	lastPassedAtMs: number | null;
}

const EVIDENCE_SCRIPT = `
local mode, identity, roundId, owner = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local policy = cjson.decode(ARGV[5])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local raw = redis.call('GET', KEYS[1])
local state
local function integer(value)
  return type(value) == 'number' and value == value and value >= 0 and value <= 9007199254740991 and value % 1 == 0
end
if raw then
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' and type(decoded.identity) == 'string' and integer(decoded.count) and integer(decoded.fence) and integer(decoded.clock) and type(decoded.ready) == 'boolean' then
    local passesValid = decoded.count == 0 or (integer(decoded.first) and integer(decoded.last) and decoded.last >= decoded.first)
    local flight = decoded.inflight
    local flightValid = not flight or (type(flight) == 'table' and type(flight.id) == 'string' and type(flight.owner) == 'string' and flight.fence == decoded.fence and integer(flight.started) and integer(flight.deadline) and flight.deadline > flight.started)
    if passesValid and flightValid then state = decoded end
  end
end
local function fresh()
  return { identity = identity, count = 0, fence = 0, clock = now, ready = false }
end
local function reset()
  state.count = 0; state.first = nil; state.last = nil; state.ready = false; state.completedId = nil; state.completedOwner = nil; state.completedStarted = nil
end
local function save()
  state.clock = now
  redis.call('PSETEX', KEYS[1], policy.evidenceTtlMs, cjson.encode(state))
end
local function reply(status)
  return cjson.encode({ status = status, identityKey = identity, roundId = state.completedId or roundId, ownerToken = state.completedOwner or owner, fence = state.fence, ready = state.ready or false, count = state.count, firstPassedAtMs = state.first or cjson.null, lastPassedAtMs = state.last or cjson.null })
end
if not state then
  state = fresh()
  if mode ~= 'begin' then return reply('missing') end
end
if now < state.clock then
  reset(); state.inflight = nil; state.fence = state.fence + 1; save()
  return reply('clock-reset')
end
if mode == 'invalidate' then
  if state.inflight and state.inflight.deadline > now and state.inflight.owner ~= owner then return reply('busy') end
  reset(); state.inflight = nil; state.fence = state.fence + 1; save(); return reply('reset')
end
if state.identity ~= identity then
  if mode ~= 'begin' then return reply('missing') end
  state = fresh()
end
if mode == 'begin' then
  if state.inflight and state.inflight.deadline > now then return reply('busy') end
  if state.inflight or (state.last and now - state.last > policy.maximumGapMs) then reset() end
  state.fence = state.fence + 1
  state.inflight = { id = roundId, owner = owner, fence = state.fence, started = now, deadline = now + policy.claimTtlMs }
  save()
  return cjson.encode({ status = 'claimed', identityKey = identity, roundId = roundId, ownerToken = owner, fence = state.fence, startedAtMs = now })
end
if mode == 'complete' then
  local claim = state.inflight
  if not claim or claim.id ~= roundId or claim.owner ~= owner or claim.fence ~= tonumber(ARGV[6]) then return reply('stale') end
  state.inflight = nil
  local observedStart, observedEnd = tonumber(ARGV[8]), tonumber(ARGV[9])
  local fresh = integer(observedStart) and integer(observedEnd) and observedStart >= claim.started - policy.maximumClockSkewMs and observedEnd >= observedStart and observedEnd - observedStart <= policy.roundBudgetMs and observedEnd <= now + policy.maximumClockSkewMs and now - observedEnd <= policy.maximumReceiptAgeMs + policy.maximumClockSkewMs
  if now >= claim.deadline or now - claim.started > policy.roundBudgetMs or not fresh or ARGV[7] ~= '1' then
    reset(); save(); return reply('reset')
  end
  if state.last and (now < state.last or now - state.last > policy.maximumGapMs) then reset() end
  if state.count == 0 then state.first = now end
  state.count = state.count + 1; state.last = now
  state.completedId = roundId; state.completedOwner = owner; state.completedStarted = claim.started
  state.ready = state.count >= policy.minimumRounds and now - state.first >= policy.minimumSpanMs
  save()
  return reply(state.ready and 'ready' or 'pending')
end
if mode == 'validate' then
  local qualified = state.count >= policy.minimumRounds and integer(state.first) and integer(state.last) and state.last >= state.first and state.last - state.first >= policy.minimumSpanMs
  local valid = qualified and not state.inflight and state.ready and state.completedId == roundId and state.completedOwner == owner and state.fence == tonumber(ARGV[6]) and state.last == tonumber(ARGV[7]) and state.first == tonumber(ARGV[8]) and state.count == tonumber(ARGV[9]) and state.completedStarted == tonumber(ARGV[10]) and state.last and now >= state.last and now - state.last <= policy.maximumReceiptAgeMs and now - state.last <= policy.maximumGapMs
  return cjson.encode({ valid = valid and true or false })
end
return redis.error_reply('Unknown serving evidence operation')
`;

function record(value: unknown): Record<string, unknown> {
	const decoded: unknown = typeof value === "string" ? JSON.parse(value) : null;
	if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
		throw new Error("Invalid serving evidence response");
	}
	return decoded as Record<string, unknown>;
}

/** Shared evidence only. Final DB promotion additionally needs the protected owner-token fence. */
export class ServingEvidenceStore {
	public constructor(
		private readonly redis: ServingEvidenceRedis,
		private readonly policy: ServingPolicy,
	) {
		validateServingPolicy(policy);
	}

	public key(
		identity: Pick<GatewayServingIdentity, "hostname" | "bindingId">,
	): string {
		const digest = createHash("sha256")
			.update(
				JSON.stringify([identity.hostname.toLowerCase(), identity.bindingId]),
			)
			.digest("hex");
		return `worker:edge-tls:serving:${digest}`;
	}

	public async begin(
		identity: GatewayServingIdentity,
		ownerToken: string,
	): Promise<ServingClaim | null> {
		if (!ownerToken || ownerToken.length > 200) {
			throw new Error("Protected resource owner token is required");
		}
		const identityKey = servingIdentityKey(identity, this.policy);
		const roundId = randomUUID();
		const result = record(
			await this.redis.eval(
				EVIDENCE_SCRIPT,
				1,
				this.key(identity),
				"begin",
				identityKey,
				roundId,
				ownerToken,
				JSON.stringify(this.policy),
			),
		);
		if (result.status !== "claimed") {
			return null;
		}
		if (!Number.isSafeInteger(result.fence) || Number(result.fence) <= 0) {
			throw new Error("Invalid serving evidence fence");
		}
		if (
			!Number.isSafeInteger(result.startedAtMs) ||
			Number(result.startedAtMs) < 0
		) {
			throw new Error("Invalid serving claim start time");
		}
		return Object.freeze({
			identityKey,
			roundId,
			ownerToken,
			fence: Number(result.fence),
			startedAtMs: Number(result.startedAtMs),
		});
	}

	public async complete(
		identity: GatewayServingIdentity,
		claim: ServingClaim,
		observation: ServingRound,
	): Promise<ServingReceipt | null> {
		if (claim.identityKey !== servingIdentityKey(identity, this.policy)) {
			return null;
		}
		const observedClaim = observation.claim;
		const bound =
			observedClaim?.identityKey === claim.identityKey &&
			observedClaim.roundId === claim.roundId &&
			observedClaim.ownerToken === claim.ownerToken &&
			observedClaim.fence === claim.fence &&
			observedClaim.startedAtMs === claim.startedAtMs;
		const passed =
			bound && isCompleteServingRound(identity, this.policy, observation);
		const result = record(
			await this.redis.eval(
				EVIDENCE_SCRIPT,
				1,
				this.key(identity),
				"complete",
				claim.identityKey,
				claim.roundId,
				claim.ownerToken,
				JSON.stringify(this.policy),
				claim.fence,
				passed ? "1" : "0",
				observation.startedAtMs,
				observation.completedAtMs,
			),
		);
		if (
			result.status !== "ready" &&
			result.status !== "pending" &&
			result.status !== "reset"
		) {
			return null;
		}
		if (!Number.isSafeInteger(result.count) || Number(result.count) < 0) {
			throw new Error("Invalid serving evidence count");
		}
		return {
			...claim,
			ready: result.status === "ready" && result.ready === true,
			count: Number(result.count),
			firstPassedAtMs:
				typeof result.firstPassedAtMs === "number"
					? result.firstPassedAtMs
					: null,
			lastPassedAtMs:
				typeof result.lastPassedAtMs === "number"
					? result.lastPassedAtMs
					: null,
		};
	}

	public async validate(
		identity: GatewayServingIdentity,
		receipt: ServingReceipt,
	): Promise<boolean> {
		if (
			!receipt.ready ||
			receipt.identityKey !== servingIdentityKey(identity, this.policy)
		) {
			return false;
		}
		const result = record(
			await this.redis.eval(
				EVIDENCE_SCRIPT,
				1,
				this.key(identity),
				"validate",
				receipt.identityKey,
				receipt.roundId,
				receipt.ownerToken,
				JSON.stringify(this.policy),
				receipt.fence,
				receipt.lastPassedAtMs ?? -1,
				receipt.firstPassedAtMs ?? -1,
				receipt.count,
				receipt.startedAtMs,
			),
		);
		return result.valid === true;
	}

	public async invalidate(
		identity: Pick<GatewayServingIdentity, "hostname" | "bindingId">,
		ownerToken: string,
	): Promise<boolean> {
		const result = record(
			await this.redis.eval(
				EVIDENCE_SCRIPT,
				1,
				this.key(identity),
				"invalidate",
				"",
				randomUUID(),
				ownerToken,
				JSON.stringify(this.policy),
			),
		);
		return (
			result.status === "reset" ||
			result.status === "missing" ||
			result.status === "clock-reset"
		);
	}
}
