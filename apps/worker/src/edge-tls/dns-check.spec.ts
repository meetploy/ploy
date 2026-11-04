import { describe, expect, it } from "vitest";

import { evaluateEdgeDns } from "./dns-check.js";

const config = {
	cnameTargets: ["edge.meetploy.app", "meetploy.app"],
	edgeIps: new Set(["34.60.9.252", "34.1.2.3", "2600:1901::1"]),
};

describe("evaluateEdgeDns", () => {
	it("accepts a CNAME chain that reaches an edge target", () => {
		expect(
			evaluateEdgeDns(
				{
					cnameChain: ["proxy.customer.net", "edge.meetploy.app"],
					addresses: ["34.1.2.3"],
				},
				config,
			),
		).toEqual({ pointsToEdge: true, detail: "CNAME to edge.meetploy.app" });
	});

	it("accepts the legacy platform apex target", () => {
		expect(
			evaluateEdgeDns({ cnameChain: ["meetploy.app"], addresses: [] }, config)
				.pointsToEdge,
		).toBe(true);
	});

	it("accepts address records that all belong to an edge", () => {
		expect(
			evaluateEdgeDns(
				{ cnameChain: [], addresses: ["34.60.9.252", "2600:1901::1"] },
				config,
			).pointsToEdge,
		).toBe(true);
	});

	it("rejects foreign or mixed addresses", () => {
		expect(
			evaluateEdgeDns(
				{ cnameChain: [], addresses: ["34.1.2.3", "76.76.21.21"] },
				config,
			),
		).toEqual({
			pointsToEdge: false,
			detail: "Resolves to 76.76.21.21, not to Ploy",
		});
	});

	it("rejects hostnames without records", () => {
		expect(
			evaluateEdgeDns({ cnameChain: [], addresses: [] }, config).pointsToEdge,
		).toBe(false);
	});
});
