import crypto from "node:crypto";

import { redisClient } from "@/redis.js";

/** A session ends after this long without a pageview. */
export const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// Today's and yesterday's salts only (for late events and sessions spanning
// midnight). Older salts expire, so old hashes cannot be recomputed from an IP
// and user agent.
const SALT_TTL_SECONDS = 2 * 24 * 60 * 60;
// Visitor state outlives its UTC day by this long so late events still match.
const STATE_GRACE_SECONDS = 60 * 60;

const salts = new Map<string, string>();

function saltKey(day: string) {
	return `analytics:visitor-salt:${day}`;
}

function remember(day: string, salt: string) {
	for (const stale of salts.keys()) {
		if (stale < day) {
			salts.delete(stale);
		}
	}
	salts.set(day, salt);
}

async function dailySalt(day: string): Promise<string> {
	const cached = salts.get(day);
	if (cached) {
		return cached;
	}
	await redisClient.set(
		saltKey(day),
		crypto.randomBytes(32).toString("hex"),
		"EX",
		SALT_TTL_SECONDS,
		"NX",
	);
	const salt = await redisClient.get(saltKey(day));
	if (!salt) {
		throw new Error(`Visitor salt for ${day} is missing`);
	}
	remember(day, salt);
	return salt;
}

/**
 * Cookieless visitor ID, as Plausible and Fathom compute it: a keyed hash of
 * the site, IP and user agent under a random salt that rotates every UTC day.
 * The same browser on the same network is one visitor per site per day, with
 * no cookie or other state on the device. Once a day's salt expires, its
 * hashes can no longer be linked back to an IP or to other days.
 */
export function visitorHash(
	salt: string,
	host: string,
	ip: string,
	userAgent: string,
): string {
	return crypto
		.createHmac("sha256", salt)
		.update(`${host}\n${ip}\n${userAgent}`)
		.digest("hex")
		.substring(0, 32);
}

function stateKey(hash: string) {
	return `analytics:visitor:${hash}`;
}

// State is "<last pageview ms>:<pageviews in the current session>". KEYS[2] is
// the visitor under yesterday's salt: a session active at midnight continues,
// but the visitor still counts once per day.
const trackScript = `
local function parse(state)
	local sep = string.find(state, ':', 1, true)
	return tonumber(string.sub(state, 1, sep - 1)), tonumber(string.sub(state, sep + 1))
end
local now = tonumber(ARGV[1])
local timeout = tonumber(ARGV[2])
local state = redis.call('GET', KEYS[1])
local newVisitor = 0
local last = nil
local count = 0
if state then
	last, count = parse(state)
else
	newVisitor = 1
	if KEYS[2] ~= KEYS[1] then
		local previous = redis.call('GET', KEYS[2])
		if previous then
			last, count = parse(previous)
		end
	end
end
if last == nil or now - last > timeout then
	last = now
	count = 1
else
	count = count + 1
	if now > last then
		last = now
	end
end
redis.call('SET', KEYS[1], last .. ':' .. count, 'EX', ARGV[3])
return {newVisitor, count}
`;

export interface PageviewIdentity {
	visitorHash: string;
	/** First pageview of this visitor on this site in the UTC day. */
	newVisitor: boolean;
	/** Position of this pageview in its session; 1 starts a new session. */
	sessionPageview: number;
}

/**
 * Identify the visitor behind a pageview and place it in a session. A session
 * ends after 30 minutes without a pageview, measured in event time so a
 * delayed ingest does not merge or split sessions.
 */
export async function trackPageview(input: {
	host: string;
	ip: string;
	userAgent: string;
	timestamp: Date;
}): Promise<PageviewIdentity> {
	const eventMs = input.timestamp.getTime();
	const day = input.timestamp.toISOString().slice(0, 10);
	const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
	const hash = visitorHash(
		await dailySalt(day),
		input.host,
		input.ip,
		input.userAgent,
	);

	let previousHash = hash;
	if (eventMs - dayStartMs <= SESSION_TIMEOUT_MS) {
		const yesterday = new Date(dayStartMs - DAY_MS).toISOString().slice(0, 10);
		const salt =
			salts.get(yesterday) ?? (await redisClient.get(saltKey(yesterday)));
		if (salt) {
			previousHash = visitorHash(salt, input.host, input.ip, input.userAgent);
		}
	}

	const ttlSeconds =
		Math.max(0, Math.ceil((dayStartMs + DAY_MS - Date.now()) / 1000)) +
		STATE_GRACE_SECONDS;

	const [newVisitor, sessionPageview] = (await redisClient.eval(
		trackScript,
		2,
		stateKey(hash),
		stateKey(previousHash),
		eventMs,
		SESSION_TIMEOUT_MS,
		ttlSeconds,
	)) as [number, number];

	return { visitorHash: hash, newVisitor: newVisitor === 1, sessionPageview };
}
