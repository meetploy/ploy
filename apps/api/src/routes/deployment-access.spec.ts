import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";

import { db, eq, OrganizationRole, tables } from "@meetploy/db";
import { getPlatformDomain } from "@meetploy/shared";

import { deploymentAccess } from "./deployment-access.js";

import type { ServerTypes } from "@/vars.js";

const key = randomUUID().slice(0, 8);
const userId = `da-user-${key}`;
const organizationId = `da-org-${key}`;
const projectId = `da-project-${key}`;
const sessionId = `da-session-${key}`;
const branchHost = `${projectId}---feature.${getPlatformDomain(process.env)}`;

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	c.set("session", { id: sessionId } as ServerTypes["Variables"]["session"]);
	await next();
});
app.route("/deployment-access", deploymentAccess);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function grant(origin: string) {
	return await app.request("/deployment-access/grant", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ projectId, origin, path: "/page" }),
	});
}

beforeAll(async () => {
	await db
		.insert(tables.user)
		.values({ id: userId, email: `${userId}@example.com` });
	await db.insert(tables.session).values({
		id: sessionId,
		token: sessionId,
		userId,
		expiresAt: new Date(Date.now() + 60_000),
	});
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Access" });
	await db
		.insert(tables.userOrganization)
		.values({ userId, organizationId, role: OrganizationRole.VIEWER });
	await db.insert(tables.project).values({
		id: projectId,
		name: "app",
		organizationId,
		deploymentUrl: projectId,
	});
});

afterEach(() => {
	vi.unstubAllEnvs();
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

test("a member opens a preview of a new project after signing in", async () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("UI_URL", "https://ploy.example.com");
	const response = await grant(`https://${branchHost}`);
	expect(response.status).toBe(200);
	const { redirectUrl } = (await response.json()) as { redirectUrl: string };
	expect(redirectUrl).toMatch(
		`https://${branchHost}/_ploy/access/callback?code=`,
	);
	expect(new URL(redirectUrl).searchParams.get("path")).toBe("/page");
});

test("plain HTTP works only on an instance whose dashboard has no TLS", async () => {
	vi.stubEnv("NODE_ENV", "production");
	const origin = `http://${branchHost}:8080`;

	vi.stubEnv("UI_URL", "https://ploy.example.com");
	expect((await grant(origin)).status).toBe(404);
	vi.stubEnv("UI_URL", undefined);
	expect((await grant(origin)).status).toBe(404);

	vi.stubEnv("UI_URL", "http://192.0.2.1:3002");
	const response = await grant(origin);
	expect(response.status).toBe(200);
	expect(
		((await response.json()) as { redirectUrl: string }).redirectUrl,
	).toMatch(`${origin}/_ploy/access/callback?code=`);
});
