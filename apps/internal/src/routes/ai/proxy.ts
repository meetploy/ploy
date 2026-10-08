import { OpenAPIHono } from "@hono/zod-openapi";

import { proxyAIRequest } from "@meetploy/tools";

import type { ServerTypes } from "@/vars.js";

export { buildUpstreamHeaders } from "@meetploy/tools";

export const aiRoutes = new OpenAPIHono<ServerTypes>();

aiRoutes.all("/*", (c) => proxyAIRequest(c.req.raw));
