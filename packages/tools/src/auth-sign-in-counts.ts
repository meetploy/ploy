import { createHmac } from "node:crypto";

import { redisClient } from "@meetploy/cache";
import { deriveSecretKey } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { clientIpRateLimitKey } from "@meetploy/shared";

import type { SignInAttempt, SignInResult } from "./auth/types.js";

/**
 * Password sign-in counts for Ploy staff, kept in Redis for 24 hours. They
 * refuse nobody. Emails and addresses are stored only as keyed hashes, and
 * where a number is enough, only inside a HyperLogLog that cannot list them.
 */
const PREFIX = "ploy-auth:sign-in-counts";
const HOUR_MS = 60 * 60 * 1000;
const RETENTION_HOURS = 24;
/** Address and project pairs kept per hour; those with the fewest failures go. */
const MAX_ADDRESSES_PER_HOUR = 10_000;
/** Addresses read per hour to build the overview. */
const READ_ADDRESSES_PER_HOUR = 1000;
/** Attempts being stored at once; more are dropped, e.g. while Redis hangs. */
const MAX_IN_FLIGHT = 500;

const SPIKE_WINDOW_MINUTES = 10;
/**
 * Failed sign-ins of one project within a window that may be an attack. Windows
 * start at fixed times, so failures split over two of them warn later.
 */
export const SIGN_IN_SPIKE_FAILURES = 50;
/** A spike is over, and the next one warns again, after this long without one. */
const SPIKE_QUIET_SECONDS = 60 * 60;

const RESULTS = [
	"success",
	"wrong_password",
	"unknown_email",
	"refused",
] as const satisfies SignInResult[];

let inFlight = 0;

function hashSubject(kind: "address" | "email", value: string): string {
	return createHmac("sha256", deriveSecretKey("ploy-auth-sign-in-counts:v1"))
		.update(`${kind}\n${value}`)
		.digest("hex")
		.slice(0, 32);
}

function projectKey(hour: number, projectId: string, name: string): string {
	return `${PREFIX}:${String(hour)}:project:${projectId}:${name}`;
}

const projectsKey = (hour: number) => `${PREFIX}:${String(hour)}:projects`;
const addressesKey = (hour: number) => `${PREFIX}:${String(hour)}:addresses`;

/** Throws when any command failed; otherwise the replies in order. */
async function run(
	pipeline: ReturnType<typeof redisClient.pipeline>,
): Promise<unknown[]> {
	const replies = await pipeline.exec();
	if (!replies) {
		throw new Error("Redis pipeline was aborted");
	}
	return replies.map(([error, reply]) => {
		if (error) {
			throw error;
		}
		return reply;
	});
}

async function store(projectId: string, attempt: SignInAttempt): Promise<void> {
	const now = Date.now();
	const hour = Math.floor(now / HOUR_MS);
	const expiresAt = ((hour + RETENTION_HOURS) * HOUR_MS) / 1000;
	const failed = attempt.result !== "success";
	const ip = clientIpRateLimitKey(attempt.clientIp);
	const address = ip ? hashSubject("address", ip) : null;
	const email = attempt.email ? hashSubject("email", attempt.email) : null;

	const pipeline = redisClient.pipeline();
	const touched = new Set<string>();
	const key = (name: string) => {
		touched.add(name);
		return name;
	};
	const window = Math.floor(now / (SPIKE_WINDOW_MINUTES * 60 * 1000));
	const windowKey = `${PREFIX}:window:${String(window)}:${projectId}`;
	pipeline.hincrby(windowKey, "failed", failed ? 1 : 0);
	pipeline.hincrby(windowKey, "success", failed ? 0 : 1);
	pipeline.expire(windowKey, SPIKE_WINDOW_MINUTES * 60);
	pipeline.sadd(key(projectsKey(hour)), projectId);
	pipeline.hincrby(
		key(projectKey(hour, projectId, "results")),
		attempt.result,
		1,
	);
	// Successful sign-ins leave no trace of the address or email.
	if (failed && address) {
		pipeline.pfadd(
			key(projectKey(hour, projectId, "failed-addresses")),
			address,
		);
	}
	if (failed && email) {
		pipeline.pfadd(key(projectKey(hour, projectId, "failed-emails")), email);
	}
	// App servers can name any address, so only ours count across projects.
	if (failed && address && attempt.seenByEdge) {
		const addresses = key(addressesKey(hour));
		pipeline.zincrby(addresses, 1, `${address}:${projectId}`);
		pipeline.zremrangebyrank(addresses, 0, -(MAX_ADDRESSES_PER_HOUR + 1));
	}
	for (const name of touched) {
		pipeline.expireat(name, expiresAt);
	}
	const [failures, successes] = (await run(pipeline)) as number[];

	if (failed && failures >= SIGN_IN_SPIKE_FAILURES && failures > successes) {
		await warnOncePerSpike(projectId, hour, failures, successes);
	}
}

async function warnOncePerSpike(
	projectId: string,
	hour: number,
	failures: number,
	successes: number,
): Promise<void> {
	const warnedKey = `${PREFIX}:warned:${projectId}`;
	const first = await redisClient.set(
		warnedKey,
		"1",
		"EX",
		SPIKE_QUIET_SECONDS,
		"NX",
	);
	if (!first) {
		await redisClient.expire(warnedKey, SPIKE_QUIET_SECONDS);
		return;
	}
	const [addresses, emails] = await Promise.all([
		redisClient.pfcount(projectKey(hour, projectId, "failed-addresses")),
		redisClient.pfcount(projectKey(hour, projectId, "failed-emails")),
	]);
	logger.warn("Many failed sign-ins on a Ploy Auth project", {
		projectId,
		windowMinutes: SPIKE_WINDOW_MINUTES,
		failures,
		successes,
		failedAddressesThisHour: addresses,
		failedEmailsThisHour: emails,
	});
}

/**
 * Count one password sign-in of a project in the background. Never throws and
 * never waits: without a ready Redis the attempt simply goes uncounted.
 */
export function countSignInAttempt(
	projectId: string,
	attempt: SignInAttempt,
): void {
	if (redisClient.status !== "ready" || inFlight >= MAX_IN_FLIGHT) {
		return;
	}
	inFlight += 1;
	void store(projectId, attempt)
		.catch((error: unknown) => {
			logger.warn("Sign-in attempt not counted", {
				projectId,
				error: error instanceof Error ? error.message : String(error),
			});
		})
		.finally(() => {
			inFlight -= 1;
		});
}

export interface ProjectSignInCounts {
	projectId: string;
	success: number;
	wrongPassword: number;
	unknownEmail: number;
	refused: number;
	/** Distinct addresses with a failed sign-in, about 1% accurate. */
	failedAddresses: number;
	/** Distinct emails with a failed sign-in, about 1% accurate. */
	failedEmails: number;
}

export interface AddressSignInCounts {
	/** Keyed hash; the address itself is not stored. */
	address: string;
	failures: number;
	projects: number;
}

export interface SignInCounts {
	/** Projects with the most failures first. */
	projects: ProjectSignInCounts[];
	/** Addresses with the most failures over all projects, most first. */
	addresses: AddressSignInCounts[];
}

/** The last 24 hours, or null while Redis is unavailable. Staff only. */
export async function readSignInCounts(
	limit = 50,
): Promise<SignInCounts | null> {
	if (redisClient.status !== "ready") {
		return null;
	}
	const current = Math.floor(Date.now() / HOUR_MS);
	const hours = Array.from(
		{ length: RETENTION_HOURS },
		(_, index) => current - index,
	);
	const overview = redisClient.pipeline();
	for (const hour of hours) {
		overview.smembers(projectsKey(hour));
	}
	for (const hour of hours) {
		overview.zrevrange(
			addressesKey(hour),
			0,
			READ_ADDRESSES_PER_HOUR - 1,
			"WITHSCORES",
		);
	}
	const replies = (await run(overview)) as string[][];
	const projectIds = [...new Set(replies.slice(0, hours.length).flat())];
	const projects = await Promise.all(
		projectIds.map((projectId) => readProject(projectId, hours)),
	);

	const byAddress = new Map<
		string,
		{ failures: number; projects: Set<string> }
	>();
	for (const pairs of replies.slice(hours.length)) {
		for (let index = 0; index < pairs.length; index += 2) {
			const [address, projectId] = pairs[index].split(":");
			const entry = byAddress.get(address) ?? {
				failures: 0,
				projects: new Set<string>(),
			};
			entry.failures += Number(pairs[index + 1]);
			entry.projects.add(projectId);
			byAddress.set(address, entry);
		}
	}
	const failures = (project: ProjectSignInCounts) =>
		project.wrongPassword + project.unknownEmail + project.refused;
	return {
		projects: projects
			.sort((a, b) => failures(b) - failures(a) || b.success - a.success)
			.slice(0, limit),
		addresses: [...byAddress]
			.map(([address, entry]) => ({
				address,
				failures: entry.failures,
				projects: entry.projects.size,
			}))
			.sort((a, b) => b.failures - a.failures || b.projects - a.projects)
			.slice(0, limit),
	};
}

async function readProject(
	projectId: string,
	hours: number[],
): Promise<ProjectSignInCounts> {
	const keys = (name: string) =>
		hours.map((hour) => projectKey(hour, projectId, name));
	const pipeline = redisClient.pipeline();
	pipeline.pfcount(...keys("failed-addresses"));
	pipeline.pfcount(...keys("failed-emails"));
	for (const key of keys("results")) {
		pipeline.hmget(key, ...RESULTS);
	}
	const [failedAddresses, failedEmails, ...results] = await run(pipeline);
	const total = (result: SignInResult) =>
		(results as (string | null)[][]).reduce(
			(sum, counts) => sum + Number(counts[RESULTS.indexOf(result)] ?? 0),
			0,
		);
	return {
		projectId,
		success: total("success"),
		wrongPassword: total("wrong_password"),
		unknownEmail: total("unknown_email"),
		refused: total("refused"),
		failedAddresses: Number(failedAddresses),
		failedEmails: Number(failedEmails),
	};
}
