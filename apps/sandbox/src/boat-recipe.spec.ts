import { ResponseError } from "@boatdev/sdk";
import { describe, expect, test, vi } from "vitest";

import { NATIVE_SETUP_DIAGNOSTIC_V1 as diagnosticProducer } from "@meetploy/shared";

import {
	advanceBoatRecipe,
	boatRecipeProvenance,
	BOAT_RECIPE_ARTIFACT_DIR,
	BOAT_RECIPE_MAX_MS,
	planBoatSetupRecipe,
	sha256,
	cleanupBoatRecipe,
} from "./boat-recipe.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type { BoatApi } from "@boatdev/sdk";

const now = 1_800_000_000_000;
function recipe(overrides: Partial<BoatSetupRecipe> = {}): BoatSetupRecipe {
	const script = "printf 'approved setup'";
	const bytes = Buffer.from("immutable runtime fixture");
	return {
		sourceKind: "boat-setup",
		organizationId: "org-fixture",
		projectId: "project-fixture",
		operationId: "operation-fixture",
		setupScript: script,
		sourceDigest: sha256(script),
		runtimeBundleDigest: sha256(bytes),
		cliVersions: { codex: "1.2.3", claude: "4.5.6" },
		artifacts: [
			{
				name: "runtime.mjs",
				contentBase64: bytes.toString("base64"),
				sha256: sha256(bytes),
			},
		],
		boatOrg: "personal",
		...overrides,
	};
}
function fixture() {
	const api = {
		create: vi.fn().mockResolvedValue({ sandbox: { id: "bx_builder" } }),
		get: vi.fn().mockResolvedValue({
			sandbox: {
				id: "bx_builder",
				state: "ready",
				holdsCreatorLogins: false,
				setupStatus: "done",
			},
		}),
		writeFile: vi.fn(
			async ({
				fileWriteRequest,
			}: {
				fileWriteRequest: {
					path: string;
					content: string;
					encoding: "base64" | "utf8";
				};
			}) => ({
				ok: true,
				success: true,
				type: "file.written" as const,
				path: fileWriteRequest.path,
				encoding: fileWriteRequest.encoding,
				size: Buffer.byteLength(
					fileWriteRequest.content,
					fileWriteRequest.encoding,
				),
			}),
		),
		getNamedSnapshot: vi
			.fn()
			.mockRejectedValue(
				new ResponseError(new Response(null, { status: 404 })),
			),
		saveNamedSnapshot: vi.fn().mockResolvedValue({}),
	};
	return { api, client: api as unknown as BoatApi };
}
function setupState(input = recipe()): BoatRecipeState {
	return {
		...planBoatSetupRecipe(input, now),
		phase: "setup",
		sandboxId: "bx_builder",
	};
}

describe("native Boat recipe planning", () => {
	test("explicitly refuses OCI import instead of inventing image provenance", () => {
		expect(() =>
			planBoatSetupRecipe(recipe({ sourceKind: "oci" as "boat-setup" }), now),
		).toThrow("boat_oci_import_unsupported");
	});
	test("binds approval to exact setup bytes", () => {
		expect(() =>
			planBoatSetupRecipe(recipe({ setupScript: "different" }), now),
		).toThrow("source_digest_mismatch");
	});
	test("verifies private artifact bytes and requires the approved runtime bundle", () => {
		const input = recipe();
		input.artifacts[0].contentBase64 =
			Buffer.from("tampered").toString("base64");
		expect(() => planBoatSetupRecipe(input, now)).toThrow(
			"artifact_digest_mismatch",
		);
		expect(() => planBoatSetupRecipe(recipe({ artifacts: [] }), now)).toThrow(
			"runtime_bundle_required",
		);
	});
	test.each(["../runtime", "/tmp/runtime", "runtime;echo", ".ready"])(
		"rejects unsafe artifact name %s",
		(name) => {
			const input = recipe();
			input.artifacts[0].name = name;
			expect(() => planBoatSetupRecipe(input, now)).toThrow(
				"invalid_artifacts",
			);
		},
	);
	test("canonical identity survives JSONB key reordering", () => {
		const input = recipe();
		const reordered = Object.fromEntries(
			Object.entries(input).reverse(),
		) as unknown as BoatSetupRecipe;
		reordered.cliVersions = { claude: "4.5.6", codex: "1.2.3" };
		expect(planBoatSetupRecipe(reordered, now)).toEqual(
			planBoatSetupRecipe(input, now),
		);
	});
	test("names are project/org/operation owned, valid and never global", () => {
		const first = planBoatSetupRecipe(recipe(), now);
		expect(first.templateName).toMatch(/^ploy-project-[a-f0-9]{48}$/);
		for (const change of [
			{ projectId: "other" },
			{ organizationId: "other" },
			{ operationId: "other" },
		]) {
			expect(planBoatSetupRecipe(recipe(change), now).templateName).not.toBe(
				first.templateName,
			);
		}
	});
});

describe("persisted Boat provisioning steps", () => {
	test("creates one bounded noEnv stock machine with SDK idempotency and no global template", async () => {
		const { api, client } = fixture();
		const input = recipe();
		const state = planBoatSetupRecipe(input, now);
		const next = await advanceBoatRecipe(client, input, state, now);
		expect(next).toMatchObject({ phase: "setup", sandboxId: "bx_builder" });
		const request = api.create.mock.calls[0][0];
		expect(request).toMatchObject({
			idempotencyKey: "ploy-recipe-operation-fixture",
			org: "personal",
			createSandboxRequest: {
				type: "small",
				ttlSeconds: 600,
				noEnv: true,
				snapshots: true,
			},
		});
		expect(request.createSandboxRequest.from).toBeUndefined();
		expect(request.createSandboxRequest.env).toBeUndefined();
		expect(request.createSandboxRequest.setupScript).toContain(
			"sha256sum --check --status",
		);
		expect(request.createSandboxRequest.setupScript).not.toContain(
			input.artifacts[0].contentBase64,
		);
		await advanceBoatRecipe(client, input, state, now + 1);
		expect(api.create.mock.calls[1][0]).toEqual(request);
	});
	test("does not create after deadline or with a mismatched durable identity", async () => {
		const { api, client } = fixture();
		const input = recipe();
		const state = planBoatSetupRecipe(input, now);
		await expect(
			advanceBoatRecipe(client, input, state, now + BOAT_RECIPE_MAX_MS),
		).rejects.toThrow("deadline_exceeded");
		await expect(
			advanceBoatRecipe(client, input, { ...state, recipeHash: "wrong" }, now),
		).rejects.toThrow("state_mismatch");
		expect(api.create).not.toHaveBeenCalled();
	});
	test.each([true, undefined])(
		"refuses a source with creator logins %s",
		async (holdsCreatorLogins) => {
			const { api, client } = fixture();
			api.get.mockResolvedValue({
				sandbox: { state: "ready", holdsCreatorLogins, setupStatus: "done" },
			});
			await expect(
				advanceBoatRecipe(client, recipe(), setupState(), now),
			).rejects.toThrow("account_credentials_present");
			expect(api.saveNamedSnapshot).not.toHaveBeenCalled();
		},
	);
	test("uploads bytes through authenticated file API and writes marker last, once per persisted step", async () => {
		const { api, client } = fixture();
		api.get.mockResolvedValue({
			sandbox: {
				state: "ready",
				holdsCreatorLogins: false,
				setupStatus: "running",
			},
		});
		const next = await advanceBoatRecipe(client, recipe(), setupState(), now);
		expect(next.artifactsUploaded).toBe(true);
		expect(api.writeFile.mock.calls[0][0]).toMatchObject({
			sandboxId: "bx_builder",
			fileWriteRequest: {
				path: `${BOAT_RECIPE_ARTIFACT_DIR}/runtime.mjs`,
				encoding: "base64",
			},
		});
		expect(api.writeFile.mock.calls[1][0].fileWriteRequest.path).toBe(
			`${BOAT_RECIPE_ARTIFACT_DIR}/.ready`,
		);
		await advanceBoatRecipe(client, recipe(), next, now + 1);
		expect(api.writeFile).toHaveBeenCalledTimes(2);
		expect(api.saveNamedSnapshot).not.toHaveBeenCalled();
	});
	test("setup errors do not leak script logs or source content", async () => {
		const { api, client } = fixture();
		api.get.mockResolvedValue({
			sandbox: {
				state: "ready",
				holdsCreatorLogins: false,
				setupStatus: "failed",
				setupError: "customer-private-output",
			},
		});
		await expect(
			advanceBoatRecipe(client, recipe(), setupState(), now),
		).rejects.toThrow(/^boat_recipe_setup_failed$/);
	});
	test("saves only after setup succeeded and then polls actual source-bound snapshot", async () => {
		const { api, client } = fixture();
		const input = recipe();
		const saving = await advanceBoatRecipe(
			client,
			input,
			setupState(input),
			now,
		);
		expect(saving.phase).toBe("snapshot");
		expect(api.saveNamedSnapshot.mock.calls[0][0]).toEqual({
			namedSnapshotSaveRequest: {
				sandboxId: "bx_builder",
				name: saving.templateName,
			},
		});
		api.getNamedSnapshot.mockResolvedValue({
			snapshot: {
				name: saving.templateName,
				status: "ready",
				sourceSandboxId: "bx_builder",
				snapshotId: "snapshot-frozen",
			},
		});
		const ready = await advanceBoatRecipe(client, input, saving, now + 1);
		expect(boatRecipeProvenance(input, ready)).toMatchObject({
			provider: "boat",
			sourceKind: "boat-setup",
			sourceDigest: input.sourceDigest,
			approvedRuntimeBundleDigest: input.runtimeBundleDigest,
			templateSnapshotId: "snapshot-frozen",
			verifiedIsolation: false,
		});
	});
	test("a lost save response reconciles without replacing an existing template", async () => {
		const { api, client } = fixture();
		api.getNamedSnapshot.mockResolvedValue({
			snapshot: { status: "saving", sourceSandboxId: "bx_builder" },
		});
		expect(
			(await advanceBoatRecipe(client, recipe(), setupState(), now)).phase,
		).toBe("snapshot");
		expect(api.saveNamedSnapshot).not.toHaveBeenCalled();
	});
	test("refuses a name owned by a different source sandbox", async () => {
		const { api, client } = fixture();
		api.getNamedSnapshot.mockResolvedValue({
			snapshot: {
				status: "ready",
				sourceSandboxId: "bx_other",
				snapshotId: "fake",
			},
		});
		await expect(
			advanceBoatRecipe(client, recipe(), setupState(), now),
		).rejects.toThrow("name_conflict");
		await expect(
			advanceBoatRecipe(
				client,
				recipe(),
				{ ...setupState(), phase: "snapshot" },
				now,
			),
		).rejects.toThrow("source_mismatch");
		expect(api.saveNamedSnapshot).not.toHaveBeenCalled();
	});
	test("snapshot errors and incomplete state cannot become provenance", async () => {
		const { api, client } = fixture();
		api.getNamedSnapshot.mockResolvedValue({
			snapshot: {
				status: "failed",
				sourceSandboxId: "bx_builder",
				error: "private data",
			},
		});
		await expect(
			advanceBoatRecipe(
				client,
				recipe(),
				{ ...setupState(), phase: "snapshot" },
				now,
			),
		).rejects.toThrow(/^boat_recipe_snapshot_failed$/);
		expect(() => boatRecipeProvenance(recipe(), setupState())).toThrow(
			"not_ready",
		);
	});
});

describe("owned recipe machine cleanup", () => {
	test("never deletes a caller-selected or unknown sandbox", async () => {
		const api = { deleteSandbox: vi.fn() };
		await expect(
			cleanupBoatRecipe(
				api as unknown as BoatApi,
				recipe(),
				planBoatSetupRecipe(recipe(), now),
			),
		).rejects.toThrow("requires_reconciled_sandbox");
		await expect(
			cleanupBoatRecipe(api as unknown as BoatApi, recipe(), {
				...setupState(),
				templateName: "global-default",
			}),
		).rejects.toThrow("requires_reconciled_sandbox");
		expect(api.deleteSandbox).not.toHaveBeenCalled();
	});
	test("deletes only the operation builder, retaining the independent named snapshot", async () => {
		const api = {
			deleteSandbox: vi.fn().mockResolvedValue({
				operation: { id: "delete-operation", status: "pending" },
			}),
			getDeletionOperation: vi
				.fn()
				.mockResolvedValue({ operation: { status: "completed" } }),
		};
		const deleting = await cleanupBoatRecipe(
			api as unknown as BoatApi,
			recipe(),
			setupState(),
		);
		expect(api.deleteSandbox).toHaveBeenCalledWith(
			{ sandboxId: "bx_builder", xAsciiConfirmDelete: "bx_builder" },
			expect.anything(),
		);
		expect(deleting.cleanupOperationId).toBe("delete-operation");
		const deleted = await cleanupBoatRecipe(
			api as unknown as BoatApi,
			recipe(),
			deleting,
		);
		expect(deleted.machineDeleted).toBe(true);
		expect(api.deleteSandbox).toHaveBeenCalledOnce();
	});
});

test("claimed diagnostic producer identities cannot bypass actual setup-byte validation", async () => {
	const f = fixture();
	const input = recipe();
	const state = setupState(input);
	input.sourceDigest = `sha256:${diagnosticProducer.entrySha256}`;
	f.api.get.mockResolvedValue({
		sandbox: {
			id: "bx_builder",
			state: "ready",
			holdsCreatorLogins: false,
			setupStatus: "failed",
			setupError: `${diagnosticProducer.prefix}${JSON.stringify({ version: 1, phase: "complete", exitCode: 0, sourceSha256: diagnosticProducer.bodySha256 })}`,
		},
	});
	await expect(
		advanceBoatRecipe(f.client, input, state, now + 1),
	).rejects.toThrow("source_digest_mismatch");
	expect(f.api.get).not.toHaveBeenCalled();
	expect(f.api.create).not.toHaveBeenCalled();
	expect(f.api.saveNamedSnapshot).not.toHaveBeenCalled();
});
