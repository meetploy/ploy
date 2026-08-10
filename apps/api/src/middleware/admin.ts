import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

import type { ServerTypes } from "@/vars.js";

/**
 * Instance admins are configured out of band via the ADMIN_EMAILS env var
 * (comma separated) so admin access cannot be granted through the product
 * itself. An empty list disables the admin dashboard entirely.
 */
export function isAdminEmail(email: string | null | undefined): boolean {
	const adminEmails = (process.env.ADMIN_EMAILS ?? "")
		.split(",")
		.map((value) => value.trim().toLowerCase())
		.filter(Boolean);

	if (!email || adminEmails.length === 0) {
		return false;
	}

	return adminEmails.includes(email.toLowerCase());
}

export const adminMiddleware = createMiddleware<ServerTypes>(
	async (c, next) => {
		const authUser = c.get("user");

		if (!authUser) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}

		if (!isAdminEmail(authUser.email)) {
			throw new HTTPException(403, { message: "Admin access required" });
		}

		await next();
	},
);
