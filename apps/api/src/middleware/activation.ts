import { HTTPException } from "hono/http-exception";

import {
	ACCOUNT_INACTIVE_MESSAGE,
	assertOrganizationActive,
	isSignupPaymentRequired,
	userNeedsPaymentMethod,
} from "@/lib/billing.js";

import { db } from "@meetploy/db";

import type { ServerTypes } from "@/vars.js";
import type { MiddlewareHandler } from "hono";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * What a locked account may still reach: its own profile and invitations,
 * billing (to start the trial), and reading its organizations so onboarding
 * can find the one to pay for.
 */
export function isAllowedForInactiveAccount(
	method: string,
	path: string,
): boolean {
	const segments = path.split("/").filter(Boolean);
	const [root] = segments;
	if (root === "user" || root === "billing") {
		return true;
	}
	return root === "orgs" && segments.length <= 2 && READ_METHODS.has(method);
}

/** The organization a `/orgs/{orgId}/...` sub-resource request acts on. */
export function organizationIdForPath(path: string): string | null {
	const segments = path.split("/").filter(Boolean);
	return segments[0] === "orgs" && segments.length >= 3 ? segments[1] : null;
}

/**
 * When signup requires payment, nothing works for an account until it pays or
 * redeems an invite code, and no organization can be changed until it is
 * active. Project creation and deployments check the organization again, so
 * routes outside `/orgs/{orgId}` cannot bypass this.
 */
export function requireActiveAccount(): MiddlewareHandler<ServerTypes> {
	return async (c, next) => {
		const sessionUser = c.get("user");
		if (!isSignupPaymentRequired() || !sessionUser) {
			await next();
			return;
		}

		const { method, path } = c.req;
		if (isAllowedForInactiveAccount(method, path)) {
			await next();
			return;
		}

		const user = await db.query.user.findFirst({
			where: { id: sessionUser.id },
			columns: { id: true, email: true, emailVerified: true },
		});
		if (!user || (await userNeedsPaymentMethod(user))) {
			throw new HTTPException(402, { message: ACCOUNT_INACTIVE_MESSAGE });
		}

		const organizationId = organizationIdForPath(path);
		if (organizationId && !READ_METHODS.has(method)) {
			await assertOrganizationActive(organizationId);
		}

		await next();
	};
}
