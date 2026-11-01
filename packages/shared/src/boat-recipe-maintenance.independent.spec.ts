import { describe, expect, it } from "vitest";

import { parseBoatRecipeMaintenanceRequest } from "./boat-recipe-maintenance.js";

import type { BoatRecipeMaintenanceAction } from "./boat-recipe-maintenance.js";

function request() {
	return {
		organizationId: "fixture-org",
		confirmation: "fixture-project",
		expectedPhase: "setup",
		expectedSourceDigest: `sha256:${"a".repeat(64)}`,
		expectedRecipeHash: `sha256:${"b".repeat(64)}`,
		expectedSandboxId: "bx_owned_fixture",
		expectedExpiresAt: "2026-11-01T16:30:00.123456Z",
		expectedCasToken: "v1:123456",
	};
}

describe("independent native maintenance DTO boundaries", () => {
	for (const action of ["artifact-upload", "setup-observe"] as const) {
		it(`${action} accepts only authoritative pins without releasing the setup gate`, () => {
			expect(parseBoatRecipeMaintenanceRequest(request(), action)).toEqual(
				request(),
			);
		});
		it(`${action} rejects a hidden gate-release flag`, () => {
			expect(() =>
				parseBoatRecipeMaintenanceRequest(
					{ ...request(), releaseSetupGate: true },
					action,
				),
			).toThrow();
		});
	}
	it("setup-start requires literal explicit approval", () => {
		for (const releaseSetupGate of [undefined, false, "true", 1]) {
			expect(() =>
				parseBoatRecipeMaintenanceRequest(
					{ ...request(), releaseSetupGate },
					"setup-start",
				),
			).toThrow();
		}
		expect(
			parseBoatRecipeMaintenanceRequest(
				{ ...request(), releaseSetupGate: true },
				"setup-start",
			).releaseSetupGate,
		).toBe(true);
	});
	for (const key of [
		"path",
		"bytes",
		"script",
		"provider",
		"url",
		"env",
		"expectedUpdatedAt",
	]) {
		it(`rejects caller-controlled ${key}`, () => {
			expect(() =>
				parseBoatRecipeMaintenanceRequest(
					{ ...request(), [key]: "SYNTHETIC_ONLY" },
					"artifact-upload",
				),
			).toThrow();
		});
	}
	for (const action of [
		"snapshot",
		"advance",
		"cleanup",
		"resume",
		"unknown",
	]) {
		it(`rejects runtime-invalid action ${action}`, () => {
			expect(() =>
				parseBoatRecipeMaintenanceRequest(
					request(),
					action as BoatRecipeMaintenanceAction,
				),
			).toThrow();
		});
	}
	it("does not accept an inferred, rounded expiry in place of the authoritative value", () => {
		expect(() =>
			parseBoatRecipeMaintenanceRequest(
				{ ...request(), expectedExpiresAt: "2026-11-01T16:30:00.123Z" },
				"setup-observe",
			),
		).toThrow();
	});
	it("does not coerce opaque CAS data", () => {
		let touched = false;
		const token = {
			toString() {
				touched = true;
				return "v1:123456";
			},
		};
		expect(() =>
			parseBoatRecipeMaintenanceRequest(
				{ ...request(), expectedCasToken: token },
				"setup-observe",
			),
		).toThrow();
		expect(touched).toBe(false);
	});
	it("requires the trusted private project scope when used internally", () => {
		expect(() =>
			parseBoatRecipeMaintenanceRequest(request(), "setup-observe", true),
		).toThrow();
		expect(
			parseBoatRecipeMaintenanceRequest(
				{ ...request(), projectId: "fixture-project" },
				"setup-observe",
				true,
			).projectId,
		).toBe("fixture-project");
	});
});
