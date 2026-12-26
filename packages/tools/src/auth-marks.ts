import { redisClient } from "@meetploy/cache";
import { logger } from "@meetploy/logger";

import { AuthHttpError } from "./auth/errors.js";

import type { AuthMarks } from "./auth/types.js";

const TIMEOUT_MS = 500;
const RELEASE =
	"if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

async function answer<T>(command: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			command,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("Redis did not answer in time")),
					TIMEOUT_MS,
				);
			}),
		]);
	} catch (error) {
		logger.warn("Auth marks are unavailable", {
			err: error instanceof Error ? error : new Error(String(error)),
		});
		throw new AuthHttpError(
			503,
			"Sign-in is temporarily unavailable. Please try again.",
			"temporarily_unavailable",
			{ "Retry-After": "1" },
		);
	} finally {
		clearTimeout(timer);
	}
}

/** Redis forgets a mark by itself, also if the process that set it stops. */
export const redisAuthMarks: AuthMarks = {
	async set(key, value, seconds) {
		await answer(redisClient.set(key, value, "EX", seconds));
	},
	async replace(key, value) {
		await answer(redisClient.set(key, value, "KEEPTTL", "XX"));
	},
	async claim(key, value, seconds) {
		return (
			(await answer(redisClient.set(key, value, "EX", seconds, "NX"))) === "OK"
		);
	},
	async get(key) {
		return await answer(redisClient.get(key));
	},
	async release(key, value) {
		await answer(redisClient.eval(RELEASE, 1, key, value));
	},
};
