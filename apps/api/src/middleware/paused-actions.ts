import type { ServerTypes } from "@/vars.js";
import type { Hono } from "hono";

export const PAUSED_ACTION_MESSAGE =
	"This action is paused for maintenance. Please try again later.";

const PAUSED_ACTIONS = [
	["POST", "/user/me/invite-code"],
	["DELETE", "/user/me"],
	["DELETE", "/admin/invite-codes/:id"],
] as const;

/**
 * Refuses a few actions with a 503 while a database change is released.
 * Register it before authentication, so that it runs before anything else and
 * every replica can be checked without an account. It has no switch: only a
 * release without it brings the actions back.
 */
export function pauseActions(routes: Hono<ServerTypes>): void {
	for (const [method, path] of PAUSED_ACTIONS) {
		routes.on(method, path, (c) => {
			c.header("Retry-After", "3600");
			c.header("Cache-Control", "no-store");
			return c.json(
				{ error: true, status: 503, message: PAUSED_ACTION_MESSAGE },
				503,
			);
		});
	}
}
