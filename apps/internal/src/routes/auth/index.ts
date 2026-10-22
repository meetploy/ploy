import { HTTPException } from "hono/http-exception";

import { redisClient } from "@/redis.js";
import { dbService } from "@/services/db.js";

import { db } from "@meetploy/db";
import { setDiagnosticOrganization } from "@meetploy/instrumentation";
import { logger } from "@meetploy/logger";
import {
	createAuthRoutes,
	PLOY_AUTH_TABLES,
	type AuthRuntime,
	type AuthSettings,
	type AuthStore,
	type RateLimiter,
} from "@meetploy/tools/auth";

import type { Context } from "hono";

const RATE_LIMIT_TIMEOUT_MS = 500;

/**
 * Fixed-window counter in Redis. Fails open: an unavailable Redis must not
 * lock every user out of sign-in.
 */
export const redisRateLimiter: RateLimiter = {
	async hit(key, limit, windowSeconds) {
		try {
			const results = await Promise.race([
				redisClient
					.multi()
					.set(key, 0, "EX", windowSeconds, "NX")
					.incr(key)
					.ttl(key)
					.exec(),
				new Promise<null>((resolve) => {
					setTimeout(() => {
						resolve(null);
					}, RATE_LIMIT_TIMEOUT_MS);
				}),
			]);
			if (!results) {
				return { allowed: true, retryAfter: 0 };
			}
			const count = Number(results[1]?.[1] ?? 0);
			const ttl = Number(results[2]?.[1] ?? windowSeconds);
			return {
				allowed: count <= limit,
				retryAfter: ttl > 0 ? ttl : windowSeconds,
			};
		} catch (error) {
			logger.warn("Auth rate limiter unavailable, allowing request", {
				err: error instanceof Error ? error : new Error(String(error)),
			});
			return { allowed: true, retryAfter: 0 };
		}
	},
};

function databaseStore(databaseId: string): AuthStore {
	return {
		query: (sql, params) => dbService.query(databaseId, sql, params),
		execute: (sql, params) => dbService.execute(databaseId, sql, params),
		exec: (sql) => dbService.exec(databaseId, sql),
	};
}

/** The handler forwards the browser-facing origin; accept only a bare origin. */
export function parsePublicOrigin(raw: string | undefined): string | null {
	if (!raw) {
		return null;
	}
	try {
		const url = new URL(raw);
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return null;
		}
		return url.origin;
	} catch {
		return null;
	}
}

async function resolveRuntime(c: Context): Promise<AuthRuntime> {
	const projectId = c.req.param("projectId") ?? "";
	const deploymentId = c.req.param("deploymentId") ?? "";
	const deployment = await db.query.deployment.findFirst({
		where: { id: deploymentId, projectId },
		columns: { id: true },
		with: { project: { columns: { organizationId: true, name: true } } },
	});
	if (!deployment?.project) {
		throw new HTTPException(404, { message: "Deployment not found" });
	}
	setDiagnosticOrganization(c, deployment.project.organizationId);

	const binding = await db.query.projectAuthBinding.findFirst({
		where: { projectId },
		with: { providers: true },
	});
	if (!binding) {
		throw new HTTPException(404, { message: "Auth binding not found" });
	}

	const providers: AuthSettings["providers"] = {};
	for (const provider of binding.providers) {
		if (provider.enabled) {
			providers[provider.provider] = {
				clientId: provider.clientId,
				clientSecret: provider.clientSecret,
				teamId: provider.teamId,
				keyId: provider.keyId,
			};
		}
	}

	const origin = parsePublicOrigin(c.req.header("X-Ploy-Public-Origin"));
	return {
		scope: projectId,
		store: databaseStore(binding.databaseId),
		schemaKey: binding.databaseId,
		tables: PLOY_AUTH_TABLES,
		secret: binding.jwtSecret,
		settings: {
			passwordEnabled: binding.passwordEnabled,
			passkeyEnabled: binding.passkeyEnabled,
			allowSignups: binding.allowSignups,
			requireName: binding.requireName,
			sessionExpiry: binding.sessionExpiry,
			providers,
		},
		authBaseUrl: origin ? `${origin}/_ploy/auth` : null,
		appOrigin: origin,
		isAllowedAppOrigin: (candidate: string) => candidate === origin,
		clientIp: c.req.header("X-Ploy-Client-Ip") ?? null,
		secureCookies: origin
			? origin.startsWith("https:")
			: process.env.NODE_ENV === "production",
		rateLimiter: redisRateLimiter,
		rpName: deployment.project.name,
	};
}

/**
 * Ploy Auth for deployments, mounted at
 * `/runtime/:projectId/:deploymentId/auth`. Reached by the handler's
 * `/_ploy/auth/*` proxy and by the worker's scoped `PLOY_AUTH` binding.
 */
export const authRoutes = createAuthRoutes({ resolveRuntime });
