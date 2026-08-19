import { describe, expect, it } from "vitest";

import { getRouteTemplate } from "./http-route.js";

import type { Context } from "hono";

describe("getRouteTemplate", () => {
	it("reads routes through the request instance", () => {
		const context = {
			req: {
				matchedRoutes: [{ path: "*" }, { path: "/users/:id" }],
			},
		} as unknown as Context;

		expect(getRouteTemplate(context)).toBe("/users/:id");
	});

	it("omits wildcard-only matches", () => {
		const context = {
			req: {
				matchedRoutes: [{ path: "*" }, { path: "/*" }],
			},
		} as unknown as Context;

		expect(getRouteTemplate(context)).toBeUndefined();
	});
});
