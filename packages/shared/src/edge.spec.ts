import { describe, expect, it } from "vitest";

import {
	getEdgeCnameTarget,
	getEdgeCnameTargets,
	isReservedDeploymentSubdomain,
} from "./edge.js";

describe("edge conventions", () => {
	it("falls back to the platform domain without a dedicated target", () => {
		expect(getEdgeCnameTarget({ CUSTOM_DOMAIN: "meetploy.app" })).toBe(
			"meetploy.app",
		);
		expect(getEdgeCnameTarget({})).toBe("ploy.localtest.me");
	});

	it("keeps the platform apex as an accepted target", () => {
		expect(
			getEdgeCnameTargets({
				CUSTOM_DOMAIN: "meetploy.app",
				PLOY_EDGE_CNAME_TARGET: "edge.meetploy.app",
			}),
		).toEqual(["edge.meetploy.app", "meetploy.app"]);
		expect(getEdgeCnameTargets({ CUSTOM_DOMAIN: "meetploy.app" })).toEqual([
			"meetploy.app",
		]);
	});

	it("reserves the edge subdomain and its shards only", () => {
		expect(isReservedDeploymentSubdomain("edge")).toBe(true);
		expect(isReservedDeploymentSubdomain("EDGE")).toBe(true);
		expect(isReservedDeploymentSubdomain("edge-1")).toBe(true);
		expect(isReservedDeploymentSubdomain("edge-42")).toBe(true);
		expect(isReservedDeploymentSubdomain("edge-123")).toBe(false);
		expect(isReservedDeploymentSubdomain("edge-0")).toBe(false);
		expect(isReservedDeploymentSubdomain("edgy")).toBe(false);
		expect(isReservedDeploymentSubdomain("my-edge")).toBe(false);
	});
});
