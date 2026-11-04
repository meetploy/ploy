import { HTTPException } from "hono/http-exception";

import { verifyProjectAccess } from "@/lib/project-access.js";
import { assertOrganizationManager } from "@/middleware/organization-role.js";
import { analyticsRateLimit } from "@/services/product-analytics.js";

import type { ServerTypes } from "@/vars.js";
import type { Context } from "hono";

/** Owners and admins of the project's organization, rate limited like erasure. */
export async function authorizeAnalyticsDeletion(
	c: Context<ServerTypes>,
	projectId: string,
) {
	const user = c.get("user");
	if (!user) {
		throw new HTTPException(401, { message: "Unauthorized" });
	}
	const project = await verifyProjectAccess(user.id, projectId);
	await assertOrganizationManager(user.id, project.organizationId);
	await analyticsRateLimit(`erase:${projectId}`, 30);
	return user;
}
