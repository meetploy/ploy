import { Redis } from "ioredis";

import { logger } from "@ploy/logger";

export const redisClient = new Redis({
	host: process.env.REDIS_HOST || "localhost",
	port: Number(process.env.REDIS_PORT) || 6380,
	password: process.env.REDIS_PASSWORD,
});

redisClient.on("error", (err: unknown) =>
	logger.error(
		"Redis Client Error for deployment-resolver",
		err instanceof Error ? err : new Error(String(err)),
	),
);
