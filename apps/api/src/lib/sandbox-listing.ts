import { z } from "@hono/zod-openapi";

import { SandboxStatus } from "@meetploy/db";

export const sandboxListQuery = {
	status: z.nativeEnum(SandboxStatus).optional().openapi({
		description:
			"Only sandboxes in this status. Use `destroyed` for history; overrides includeDestroyed.",
	}),
	includeDestroyed: z.enum(["true", "false"]).optional().openapi({
		description: "Also list destroyed sandboxes (default false).",
	}),
};

/** Status filter for listings: active sandboxes unless the caller asks for history. */
export function sandboxStatusWhere(query: {
	status?: SandboxStatus;
	includeDestroyed?: "true" | "false";
}): { status?: { eq: SandboxStatus } | { ne: SandboxStatus } } {
	if (query.status) {
		return { status: { eq: query.status } };
	}
	return query.includeDestroyed === "true"
		? {}
		: { status: { ne: SandboxStatus.DESTROYED } };
}
