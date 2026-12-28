import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import {
	DEPLOYMENT_ACCESS_SESSION_TTL_MS,
	exchangeDeploymentAccessCode,
	revokeDeploymentAccessSession,
	verifyDeploymentAccessSession,
} from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";

// Called by the handler for hosts the resolver marked as protected. The
// project id is the one the handler resolved from the request's own host, so a
// code or session issued for another project or host never matches.
export const deploymentAccessRoutes = new OpenAPIHono<ServerTypes>();

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const scopeSchema = z.object({
	projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
	host: z
		.string()
		.regex(/^[A-Za-z0-9.-]{1,253}$/)
		.transform((host) => host.toLowerCase()),
});

const exchangeSchema = scopeSchema.extend({ code: tokenSchema });
const verifySchema = scopeSchema.extend({ token: tokenSchema });

deploymentAccessRoutes.post("/exchange", async (c) => {
	const parsed = exchangeSchema.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) {
		return c.json({ error: "Invalid sign-in code" }, 400);
	}
	const { code, projectId, host } = parsed.data;
	const session = await exchangeDeploymentAccessCode(code, {
		projectId,
		host,
	});
	if (!session) {
		return c.json({ error: "Sign-in code is invalid or expired" }, 403);
	}
	return c.json({
		token: session.token,
		maxAgeSeconds: Math.floor(DEPLOYMENT_ACCESS_SESSION_TTL_MS / 1000),
		user: { id: session.user.userId, email: session.user.email },
	});
});

deploymentAccessRoutes.post("/verify", async (c) => {
	const parsed = verifySchema.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) {
		return c.json({ error: "Invalid access session" }, 400);
	}
	const { token, projectId, host } = parsed.data;
	const user = await verifyDeploymentAccessSession(token, { projectId, host });
	if (!user) {
		return c.json({ error: "Access session is invalid or expired" }, 403);
	}
	return c.json({ user: { id: user.userId, email: user.email } });
});

deploymentAccessRoutes.post("/revoke", async (c) => {
	const parsed = z
		.object({ token: tokenSchema })
		.safeParse(await c.req.json().catch(() => null));
	if (parsed.success) {
		await revokeDeploymentAccessSession(parsed.data.token);
	}
	return c.body(null, 204);
});
