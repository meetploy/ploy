import { Hono } from "hono";

import { APPLE_PUSH_ROUTES } from "@meetploy/shared";

import { createApplePushForwarder } from "./forward.js";

import type { ServerTypes } from "@/vars.js";

export const applePushRoutes = new Hono<ServerTypes>();

const forward = createApplePushForwarder();

for (const [origin, route] of APPLE_PUSH_ROUTES) {
	applePushRoutes.all(route, (c) => forward(origin, c.req.raw));
}
