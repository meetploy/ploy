import { describe, expect, it } from "vitest";

import { parseGatewayServingProfile } from "./serving-profile.js";
import { testPolicy } from "./test-serving.js";

const configured = {
	gatewayAddresses: ["192.0.2.1"],
	plannedFamilies: ["ipv4"],
	policy: { ...testPolicy, claimTtlMs: 60 },
};

function registerProfileTests() {
	describe("explicit serving profile", () => {
		it("does not choose production defaults when missing", () => {
			expect(parseGatewayServingProfile(undefined)).toBeNull();
			expect(parseGatewayServingProfile("")).toBeNull();
		});
		it("requires every reviewed timing/clock field", () => {
			expect(() =>
				parseGatewayServingProfile(
					JSON.stringify({
						...configured,
						policy: { version: "synthetic", minimumRounds: 6 },
					}),
				),
			).toThrow();
		});
		it("accepts an explicitly configured literal Gateway profile", () => {
			expect(
				parseGatewayServingProfile(JSON.stringify(configured))?.plannedFamilies,
			).toEqual(["ipv4"]);
		});
		it("does not resolve a caller-supplied hostname or mapped-family substitute", () => {
			expect(() =>
				parseGatewayServingProfile(
					JSON.stringify({
						...configured,
						gatewayAddresses: ["customer.example.test"],
					}),
				),
			).toThrow();
			expect(() =>
				parseGatewayServingProfile(
					JSON.stringify({
						...configured,
						gatewayAddresses: ["::ffff:192.0.2.1"],
					}),
				),
			).toThrow();
		});
		it("requires budget for DNS, TLS and protected promotion without a long lease", () => {
			expect(() =>
				parseGatewayServingProfile(
					JSON.stringify({
						...configured,
						policy: { ...testPolicy, claimTtlMs: 40 },
					}),
				),
			).toThrow();
		});
		it("does not echo malformed configuration into an error", () => {
			expect(() =>
				parseGatewayServingProfile("not-json-synthetic-private-input"),
			).toThrow("Invalid Gateway serving profile JSON");
		});
	});
}
registerProfileTests();
