import { Redis } from "ioredis";

import { logger } from "@meetploy/logger";

export const redisClient = new Redis({
	host: process.env.EDGE_REDIS_HOST ?? process.env.REDIS_HOST ?? "localhost",
	port: Number(process.env.EDGE_REDIS_PORT ?? process.env.REDIS_PORT) || 6380,
	password: process.env.EDGE_REDIS_PASSWORD ?? process.env.REDIS_PASSWORD,
});

redisClient.on("error", (err: unknown) => {
	logger.error(
		"Redis Client Error for internal",
		err instanceof Error ? err : new Error(String(err)),
	);
});
