import { createHash } from "node:crypto";

import { beforeEach, describe, expect, test, vi } from "vitest";

import {
	createSandboxRecipeCommand,
	readRecipeInputs,
	runSandboxRecipe,
} from "./sandbox-recipe.js";

import type * as ApiClientModule from "@/lib/api-client.js";

const mocks = vi.hoisted(() => ({
	readFile: vi.fn(),
	post: vi.fn(),
	get: vi.fn(),
	client: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ readFile: mocks.readFile }));
vi.mock("@/lib/api-client.js", async (original) => ({
	...(await original<typeof ApiClientModule>()),
	getApiClient: mocks.client,
}));

const script = Buffer.from("printf approved");
const bundle = Buffer.from("runtime-fixture");
const digest = `sha256:${createHash("sha256").update(script).digest("hex")}`;
const options = {
	org: "org-fixture",
	confirm: "project-fixture",
	setup: "setup.sh",
	sourceDigest: digest,
	artifact: ["runtime.mjs=runtime.mjs"],
	runtimeBundle: "runtime.mjs",
	cliVersions: "manifest.json",
	idempotencyKey: "fixture-operation",
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.client.mockResolvedValue({ POST: mocks.post, GET: mocks.get });
	mocks.readFile.mockImplementation(async (path: string) =>
		path === "setup.sh"
			? script
			: path === "runtime.mjs"
				? bundle
				: '{"fixture":"1.2.3"}',
	);
	const response = {
		data: {
			operation: { id: "operation-fixture", phase: "pending", errorCode: null },
		},
		response: new Response(null, { status: 200 }),
	};
	mocks.post.mockResolvedValue(response);
	mocks.get.mockResolvedValue(response);
});

describe("Ploy native sandbox recipe CLI", () => {
	test("exposes setup/status/advance/activate/cleanup without arbitrary capabilities", () => {
		const command = createSandboxRecipeCommand();
		expect(command.commands.map((child) => child.name())).toEqual([
			"prepare",
			"status",
			"advance",
			"cleanup",
			"activate",
		]);
		expect(command.helpInformation()).not.toContain("cap-add");
	});
	test("approves exact local script bytes and privately packages content-addressed runtime artifact", async () => {
		const input = await readRecipeInputs(options);
		expect(input).toMatchObject({
			sourceKind: "boat-setup",
			sourceDigest: digest,
			setupScript: script.toString(),
			artifacts: [
				{ name: "runtime.mjs", contentBase64: bundle.toString("base64") },
			],
		});
		expect(input.runtimeBundleDigest).toBe(
			`sha256:${createHash("sha256").update(bundle).digest("hex")}`,
		);
	});
	test("fails changed approved bytes before submitting a provisioning operation", async () => {
		await expect(
			readRecipeInputs({
				...options,
				sourceDigest: `sha256:${"0".repeat(64)}`,
			}),
		).rejects.toThrow("does not match");
		expect(mocks.post).not.toHaveBeenCalled();
	});
	test("rejects path traversal artifact names and a missing runtime bundle", async () => {
		await expect(
			readRecipeInputs({ ...options, artifact: ["../runtime=runtime.mjs"] }),
		).rejects.toThrow("safe-name");
		await expect(
			readRecipeInputs({ ...options, runtimeBundle: "missing" }),
		).rejects.toThrow("named runtime bundle");
	});
	test("requires exact project confirmation before any authenticated mutation", async () => {
		await expect(
			runSandboxRecipe("prepare", "project-fixture", {
				...options,
				confirm: "other",
			}),
		).rejects.toThrow("exactly match");
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("prepare pins org/project and sends only native setup fields to authenticated platform API", async () => {
		await runSandboxRecipe("prepare", "project-fixture", options);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-recipes",
			expect.objectContaining({
				params: expect.objectContaining({
					path: { projectId: "project-fixture", operationId: "" },
				}),
				body: expect.objectContaining({
					organizationId: "org-fixture",
					confirmation: "project-fixture",
					sourceKind: "boat-setup",
				}),
			}),
		);
	});
	test("status is read-only and never creates a machine", async () => {
		await runSandboxRecipe(
			"status",
			"project-fixture",
			{ org: "org-fixture" },
			"operation-fixture",
		);
		expect(mocks.get).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-recipes/{operationId}",
			expect.objectContaining({
				params: {
					path: {
						projectId: "project-fixture",
						operationId: "operation-fixture",
					},
					query: { organizationId: "org-fixture" },
				},
			}),
		);
		expect(mocks.post).not.toHaveBeenCalled();
	});
	test("activate selects software only, with no supplied snapshot or proof assertions", async () => {
		await runSandboxRecipe(
			"activate",
			"project-fixture",
			options,
			"operation-fixture",
		);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-recipes/{operationId}/activate",
			expect.objectContaining({
				body: {
					organizationId: "org-fixture",
					confirmation: "project-fixture",
				},
			}),
		);
	});
	test("cleanup requires DELETE and preserves exact operation identity", async () => {
		await expect(
			runSandboxRecipe(
				"cleanup",
				"project-fixture",
				options,
				"operation-fixture",
			),
		).rejects.toThrow("DELETE");
		expect(mocks.post).not.toHaveBeenCalled();
		await runSandboxRecipe(
			"cleanup",
			"project-fixture",
			{ ...options, cleanupConfirmation: "DELETE" },
			"operation-fixture",
		);
		expect(mocks.post).toHaveBeenCalledWith(
			"/projects/{projectId}/sandbox-recipes/{operationId}/cleanup",
			expect.objectContaining({
				body: {
					organizationId: "org-fixture",
					confirmation: "project-fixture",
					cleanupConfirmation: "DELETE",
				},
			}),
		);
	});
});

test("read-only recipe status preserves sanitized failure metadata without another provisioning call", async () => {
	const primaryFailure = {
		version: 1,
		code: "boat_recipe_setup_failed",
		operationId: "operation-fixture",
		sourceDigest: digest,
		phase: "setup",
		observedAt: "2026-10-31T23:50:29.360Z",
		providerState: "ready",
		setupStatus: "failed",
		exitCode: null,
	};
	mocks.get.mockResolvedValue({
		data: {
			operation: {
				id: "operation-fixture",
				phase: "failed",
				errorCode: "boat_recipe_setup_failed",
				primaryFailure,
				cleanupErrorCode: null,
				machineCleanup: "completed",
			},
		},
		response: new Response(null, { status: 200 }),
	});
	const result = await runSandboxRecipe(
		"status",
		"project-fixture",
		{ org: "org-fixture" },
		"operation-fixture",
	);
	expect(result.operation).toMatchObject({
		primaryFailure,
		cleanupErrorCode: null,
		machineCleanup: "completed",
	});
	expect(mocks.get).toHaveBeenCalledOnce();
	expect(mocks.post).not.toHaveBeenCalled();
});

describe("activate --expected-revision", () => {
	const activate = (expectedRevision?: string) =>
		runSandboxRecipe(
			"activate",
			"project-fixture",
			{ ...options, expectedRevision },
			"operation-fixture",
		);
	test("sends the revision as a number, once", async () => {
		await activate("34");
		expect(mocks.post).toHaveBeenCalledOnce();
		expect(mocks.post.mock.calls[0][1].body).toEqual({
			organizationId: "org-fixture",
			confirmation: "project-fixture",
			expectedRevision: 34,
		});
	});
	test("shows why nothing was activated and does not try again", async () => {
		mocks.post.mockResolvedValue({
			response: new Response(null, { status: 409 }),
			error: { message: "Nothing was activated: stale" },
		});
		await expect(activate("34")).rejects.toThrow("Nothing was activated");
		expect(mocks.post).toHaveBeenCalledOnce();
	});
	test.each(["0", "-1", "1.5", "x", ""])(
		"refuses %j locally",
		async (value) => {
			await expect(activate(value)).rejects.toThrow("positive integer");
			expect(mocks.post).not.toHaveBeenCalled();
		},
	);
});
