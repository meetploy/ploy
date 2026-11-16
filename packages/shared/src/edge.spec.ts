import { describe, expect, it } from "vitest";

import {
	domainAndParents,
	isPlatformHostname,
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

describe("isPlatformHostname", () => {
	const env = {
		CUSTOM_DOMAIN: "meetploy.app",
		PLOY_EDGE_CNAME_TARGET: "edge.meetploy.net",
	};

	it.each([
		"meetploy.app",
		"victim-123.meetploy.app",
		"victim-123---main.meetploy.app",
		"VICTIM.MeetPloy.App.",
		"edge.meetploy.net",
		"x.edge.meetploy.net",
	])("treats %s as a platform hostname", (hostname) => {
		expect(isPlatformHostname(hostname, env)).toBe(true);
	});

	it.each(["example.com", "notmeetploy.app", "meetploy.app.example.com"])(
		"treats %s as a customer hostname",
		(hostname) => {
			expect(isPlatformHostname(hostname, env)).toBe(false);
		},
	);
});

describe("domainAndParents", () => {
	it("lists the name and each parent above the TLD", () => {
		expect(domainAndParents("A.www.Example.com")).toEqual([
			"a.www.example.com",
			"www.example.com",
			"example.com",
		]);
	});
});
