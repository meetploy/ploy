import type { Context } from "hono";

export function getRouteTemplate(c: Context): string | undefined {
	const routes = c.req.matchedRoutes;
	for (let index = routes.length - 1; index >= 0; index--) {
		const path = routes[index]?.path;
		if (path && path !== "*" && path !== "/*") {
			return path;
		}
	}

	return undefined;
}
