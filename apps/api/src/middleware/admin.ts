import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";

import type { ServerTypes } from "@/vars.js";

interface AdminCandidate {
	email?: string | null;
	emailVerified?: boolean | null;
}

function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

/**
 * Instance admins with full access to the admin dashboard are configured out of
 * band via the ADMIN_FULL_ACCESS_EMAILS env var (comma separated) so admin
 * access cannot be granted through the product itself. Matching is
 * case-insensitive and only applies to verified email addresses. An empty list
 * disables the admin dashboard entirely.
 */
export function hasAdminFullAccess(
	user: AdminCandidate | null | undefined,
): boolean {
	if (!user?.email || !user.emailVerified) {
		return false;
	}

	const adminEmails = (process.env.ADMIN_FULL_ACCESS_EMAILS ?? "")
		.split(",")
		.map(normalizeEmail)
		.filter(Boolean);

	return adminEmails.includes(normalizeEmail(user.email));
}

export const adminMiddleware = createMiddleware<ServerTypes>(
	async (c, next) => {
		const authUser = c.get("user");

		if (!authUser) {
			throw new HTTPException(401, { message: "Unauthorized" });
		}

		if (!hasAdminFullAccess(authUser)) {
			throw new HTTPException(403, { message: "Admin access required" });
		}

		await next();
	},
);
