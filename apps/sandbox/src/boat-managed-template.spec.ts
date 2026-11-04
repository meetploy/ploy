import { describe, expect, it, vi } from "vitest";

import {
	advanceBoatRecipe,
	planBoatSetupRecipe,
	sha256,
} from "./boat-recipe.js";

import type { BoatSetupRecipe } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";

function recipeFixture(): BoatSetupRecipe {
	const setupScript = "true\n",
		artifact = Buffer.from("PUBLIC-runtime");
	return {
		sourceKind: "boat-setup",
		organizationId: "PUBLIC-org",
		projectId: "PUBLIC-project",
		operationId: "PUBLIC-server-operation",
		boatOrg: "PUBLIC-org-id",
		setupScript,
		sourceDigest: sha256(setupScript),
		runtimeBundleDigest: sha256(artifact),
		cliVersions: { node: "24.13.1" },
		artifacts: [
			{
				name: "runtime.js",
				sha256: sha256(artifact),
				contentBase64: artifact.toString("base64"),
			},
		],
	};
}
function managedTemplateWriterTests() {
	it("binds the managed name to server operation, organization/project and exact artifact bytes", () => {
		const recipe = recipeFixture(),
			first = planBoatSetupRecipe(recipe);
		expect(first.templateName).toBe(
			`ploy-project-${first.recipeHash.slice(7, 55)}`,
		);
		for (const changed of [
			{ ...recipe, operationId: "PUBLIC-other-server-operation" },
			{ ...recipe, organizationId: "PUBLIC-other-org" },
			{ ...recipe, projectId: "PUBLIC-other-project" },
		]) {
			expect(planBoatSetupRecipe(changed).templateName).not.toBe(
				first.templateName,
			);
		}
	});
	it("cannot advance a caller-selected name or reuse changed recipe under the original state", async () => {
		const recipe = recipeFixture(),
			state = planBoatSetupRecipe(recipe),
			api = { create: vi.fn(), saveNamedSnapshot: vi.fn() };
		await expect(
			advanceBoatRecipe(api as unknown as BoatApi, recipe, {
				...state,
				templateName: "PUBLIC-caller-name",
			}),
		).rejects.toThrow("boat_recipe_state_mismatch");
		await expect(
			advanceBoatRecipe(
				api as unknown as BoatApi,
				{ ...recipe, operationId: "PUBLIC-other" },
				state,
			),
		).rejects.toThrow("boat_recipe_state_mismatch");
		expect(api.create).not.toHaveBeenCalled();
		expect(api.saveNamedSnapshot).not.toHaveBeenCalled();
	});
	it("READY is terminal and cannot rewrite the managed snapshot name on retries", async () => {
		const recipe = recipeFixture(),
			state = {
				...planBoatSetupRecipe(recipe),
				phase: "ready" as const,
				sandboxId: "bx_PUBLIC",
				snapshotId: "PUBLIC-snapshot",
			},
			api = { saveNamedSnapshot: vi.fn(), create: vi.fn() };
		await expect(
			advanceBoatRecipe(api as unknown as BoatApi, recipe, state),
		).resolves.toBe(state);
		await expect(
			advanceBoatRecipe(api as unknown as BoatApi, recipe, state),
		).resolves.toBe(state);
		expect(api.saveNamedSnapshot).not.toHaveBeenCalled();
		expect(api.create).not.toHaveBeenCalled();
	});
}
describe(
	"server-managed append-only native snapshot writer policy",
	managedTemplateWriterTests,
);
