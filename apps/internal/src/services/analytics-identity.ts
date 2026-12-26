import { redisClient } from "@/redis.js";

import { db } from "@meetploy/db";
import { requestLogsOffSql } from "@meetploy/db/anonymous-rows";
import { ingestVerifiedAuthAnalytics } from "@meetploy/tools/product-analytics";

import type { AuthAnalyticsRuntime } from "@meetploy/tools/auth";

const consumeScript =
	"local value=redis.call('GET',KEYS[1]); redis.call('DEL',KEYS[1]); if redis.call('GET',KEYS[2])~=ARGV[1] then return false end; return value";

export async function resolveAuthAnalyticsRuntime(
	projectId: string,
	origin: string | null,
): Promise<AuthAnalyticsRuntime | undefined> {
	const config = await db.query.productAnalyticsConfig.findFirst({
		where: { projectId },
		extras: { off: (table) => requestLogsOffSql(table.projectId) },
	});
	if (
		!config?.enabled ||
		config.off ||
		!config.authIdentityEnabled ||
		!origin ||
		!config.allowedOrigins.includes(origin)
	) {
		return undefined;
	}
	return {
		secret: config.pseudonymSecret,
		generation: config.updatedAt.toISOString(),
		store: {
			get: (key) => redisClient.get(key),
			async set(key, value, ttlSeconds) {
				await redisClient.set(key, value, "EX", ttlSeconds);
			},
			async delete(key) {
				await redisClient.del(key);
			},
			async consume(key, consentKey, expectedConsent) {
				const result = await redisClient.eval(
					consumeScript,
					2,
					key,
					consentKey,
					expectedConsent,
				);
				return typeof result === "string" ? result : null;
			},
		},
		ingest: (body, actorId) =>
			ingestVerifiedAuthAnalytics(
				projectId,
				origin,
				body,
				actorId,
				config.pseudonymSecret,
				config.updatedAt.toISOString(),
			),
	};
}
