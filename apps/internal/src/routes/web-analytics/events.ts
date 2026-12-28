import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { redisClient } from "@/redis.js";
import { resolveDeploymentRequestLogs } from "@/services/deployment-resolver.js";

import { WEB_ANALYTICS_MAX_BODY_BYTES } from "@meetploy/shared";
import { boundedAnalyticsBody } from "@meetploy/tools/product-analytics-body";
import { ingestWebAnalyticsBeacon } from "@meetploy/tools/web-analytics";

import type { ServerTypes } from "@/vars.js";

/**
 * Trusted ingestion of browser web analytics beacons. Only the edge handler
 * reaches this service (no customer worker is bound to it); the scope, host,
 * client IP and user agent are the handler's own resolution, while the
 * browser's beacon is untrusted input.
 */
export const webAnalyticsRoutes = new Hono<ServerTypes>();

const scopeId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ingestSchema = z
	.object({
		projectId: scopeId,
		deploymentId: scopeId,
		host: z.string().regex(/^[a-z0-9.-]{1,253}$/),
		clientIp: z.string().min(2).max(64),
		userAgent: z.string().max(1024),
		beacon: z.unknown(),
	})
	.strict();

webAnalyticsRoutes.use(
	"/events",
	boundedAnalyticsBody(WEB_ANALYTICS_MAX_BODY_BYTES + 2048),
);
webAnalyticsRoutes.post("/events", async (c) => {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		throw new HTTPException(400, { message: "Invalid web analytics event" });
	}
	const parsed = ingestSchema.safeParse(body);
	if (!parsed.success) {
		throw new HTTPException(400, { message: "Invalid web analytics event" });
	}
	const { keepsRequestLogs } = await resolveDeploymentRequestLogs(
		parsed.data.deploymentId,
	);
	const outcome = keepsRequestLogs
		? await ingestWebAnalyticsBeacon(redisClient, parsed.data)
		: "disabled";
	return c.json({ outcome });
});
