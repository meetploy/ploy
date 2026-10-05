import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

import type { ServerTypes } from "@/vars.js";

/**
 * Instance admins are configured out of band via the ADMIN_USER_IDS env var
 * (comma separated) so admin access cannot be granted through the product
 * itself. An empty list disables the admin dashboard entirely.
 */
export function isAdminUserId(userId: string | null | undefined): boolean {
	const adminUserIds = (process.env.ADMIN_USER_IDS ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);

	if (!userId || adminUserIds.length === 0) {
		return false;
	}

	return adminUserIds.includes(userId);
}

export const adminMiddleware = createMiddleware<ServerTypes>(
	async (c, next) => {
		const authUser = c.get("user");

		if (!authUser) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}

		if (!isAdminUserId(authUser.id)) {
			throw new HTTPException(403, { message: "Admin access required" });
		}

		await next();
	},
);
