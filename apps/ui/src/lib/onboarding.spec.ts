import { describe, expect, it } from "vitest";

import { getOnboardingSteps } from "./onboarding";

describe("onboarding paths", () => {
	it.each([true, false])(
		"lets teammates skip project setup (storage: %s)",
		(codeStorageEnabled) => {
			const options = {
				intent: "join" as const,
				codeStorageEnabled,
				source: "github" as const,
			};
			expect(getOnboardingSteps(options)).toEqual([
				{
					id: "welcome",
					title: "Welcome",
					customNextText: "Continue to dashboard",
				},
			]);
		},
	);
	it("keeps GitHub setup available", () => {
		expect(
			getOnboardingSteps({ codeStorageEnabled: true, source: "github" }).map(
				(step) => step.id,
			),
		).toEqual(["welcome", "source", "github-auth", "github-app", "repository"]);
	});
	it("creates a hosted repository without GitHub", () => {
		expect(
			getOnboardingSteps({ codeStorageEnabled: true, source: "ploy" }).map(
				(step) => step.id,
			),
		).toEqual(["welcome", "source", "ploy-repository"]);
	});
	it("does not offer hosted repositories when disabled", () => {
		expect(
			getOnboardingSteps({ codeStorageEnabled: false, source: "ploy" }).map(
				(step) => step.id,
			),
		).toEqual(["welcome", "github-auth", "github-app", "repository"]);
	});
});
