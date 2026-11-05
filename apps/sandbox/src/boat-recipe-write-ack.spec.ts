import { describe, expect, test, vi } from "vitest";

import { maintainBoatRecipe } from "./boat-recipe-maintenance.js";
import {
	advanceBoatRecipe,
	assertBoatRecipeWriteAck,
	BOAT_RECIPE_ARTIFACT_DIR,
	planBoatSetupRecipe,
	sha256,
} from "./boat-recipe.js";

import type { BoatRecipeState, BoatSetupRecipe } from "./boat-recipe.js";
import type {
	BoatApi,
	FileWriteRequest,
	FileWriteResponse,
} from "@boatdev/sdk";

function recipe(): BoatSetupRecipe {
	const bytes = Buffer.from([0, 255, 1, 192]);
	return {
		sourceKind: "boat-setup",
		organizationId: "PUBLIC-org",
		projectId: "PUBLIC-project",
		operationId: "PUBLIC-op",
		boatOrg: "PUBLIC-provider",
		setupScript: "true",
		sourceDigest: sha256("true"),
		runtimeBundleDigest: sha256(bytes),
		cliVersions: { node: "24.14.0" },
		artifacts: [
			bytes,
			Buffer.from("PUBLIC-setup"),
			Buffer.from("PUBLIC-manifest"),
			Buffer.from("PUBLIC-versions"),
		].map((value, index) => ({
			name: index === 0 ? "runtime.mjs" : `artifact-${index}.json`,
			contentBase64: value.toString("base64"),
			sha256: sha256(value),
		})),
	};
}
function ack(request: FileWriteRequest): FileWriteResponse {
	const encoding = request.encoding ?? "utf8";
	return {
		ok: true,
		success: true,
		type: "file.written",
		path: request.path,
		encoding,
		size: Buffer.byteLength(request.content, encoding),
	};
}
function fixture(
	rewrite: (value: FileWriteResponse, path: string) => unknown = (value) =>
		value,
) {
	const input = recipe(),
		at = Date.now();
	const state: BoatRecipeState = {
		...planBoatSetupRecipe(input, at),
		phase: "setup",
		sandboxId: "bx_PUBLIC",
	};
	const api = {
		get: vi.fn(async () => ({
			sandbox: {
				id: "bx_PUBLIC",
				state: "ready",
				setupStatus: "running",
				holdsCreatorLogins: false,
			},
		})),
		writeFile: vi.fn(
			async ({ fileWriteRequest }: { fileWriteRequest: FileWriteRequest }) =>
				rewrite(ack(fileWriteRequest), fileWriteRequest.path),
		),
		saveNamedSnapshot: vi.fn(),
		create: vi.fn(),
	};
	return { input, state, at, api, client: api as unknown as BoatApi };
}
const variants = [
	"undefined",
	"null",
	"empty",
	"ok-false",
	"success-false",
	"ok-missing",
	"success-missing",
	"truthy-string",
	"wrong-type",
	"wrong-path",
	"wrong-encoding",
	"encoded-size",
	"fractional-size",
	"negative-size",
	"nan-size",
	"array",
	"inherited",
] as const;
function corrupt(
	value: FileWriteResponse,
	kind: (typeof variants)[number],
): unknown {
	switch (kind) {
		case "undefined":
			return undefined;
		case "null":
			return null;
		case "empty":
			return {};
		case "ok-false":
			return { ...value, ok: false };
		case "success-false":
			return { ...value, success: false };
		case "ok-missing": {
			const { ok: _, ...rest } = value;
			return rest;
		}
		case "success-missing": {
			const { success: _, ...rest } = value;
			return rest;
		}
		case "truthy-string":
			return { ...value, ok: "true" };
		case "wrong-type":
			return { ...value, type: "file.read" };
		case "wrong-path":
			return { ...value, path: value.path + "-other" };
		case "wrong-encoding":
			return {
				...value,
				encoding: value.encoding === "utf8" ? "base64" : "utf8",
			};
		case "encoded-size":
			return {
				...value,
				size:
					value.encoding === "base64"
						? Math.ceil(value.size / 3) * 4
						: value.size + 1,
			};
		case "fractional-size":
			return { ...value, size: 1.5 };
		case "negative-size":
			return { ...value, size: -1 };
		case "nan-size":
			return { ...value, size: NaN };
		case "array":
			return [value];
		case "inherited":
			return Object.create(value);
	}
}
function writeAckTests() {
	for (const stage of ["artifact", "marker"] as const) {
		test.each(variants)(
			`${stage} acknowledgement rejects %s before state or later writes`,
			async (kind) => {
				const f = fixture((value, path) =>
						stage === "marker"
							? !path.endsWith("/.ready")
								? value
								: corrupt(value, kind)
							: path.endsWith("/runtime.mjs")
								? corrupt(value, kind)
								: value,
					),
					before = structuredClone(f.state);
				await expect(
					advanceBoatRecipe(f.client, f.input, f.state, f.at),
				).rejects.toThrow("boat_recipe_file_write_unacknowledged");
				expect(f.state).toEqual(before);
				expect(f.state.artifactsUploaded).toBeUndefined();
				expect(f.api.writeFile).toHaveBeenCalledTimes(
					stage === "artifact" ? 1 : 5,
				);
				if (stage === "artifact") {
					expect(
						f.api.writeFile.mock.calls.some(([call]) =>
							call.fileWriteRequest.path.endsWith("/.ready"),
						),
					).toBe(false);
				}
				expect(f.api.saveNamedSnapshot).not.toHaveBeenCalled();
				expect(f.api.create).not.toHaveBeenCalled();
			},
		);
	}
	test("actual typed positive replies preserve decoded binary size and marker UTF8 size", async () => {
		const f = fixture();
		const next = await advanceBoatRecipe(f.client, f.input, f.state, f.at);
		expect(next.artifactsUploaded).toBe(true);
		expect(f.api.writeFile).toHaveBeenCalledTimes(5);
		expect(ack(f.api.writeFile.mock.calls[0][0].fileWriteRequest).size).toBe(4);
		expect(ack(f.api.writeFile.mock.calls[4][0].fileWriteRequest).size).toBe(5);
		await advanceBoatRecipe(f.client, f.input, next, f.at + 1);
		expect(f.api.writeFile).toHaveBeenCalledTimes(5);
	});
	test("no subsequent artifact or marker after a middle artifact failure", async () => {
		const f = fixture((value, path) =>
			path.endsWith("artifact-1.json") ? { ...value, success: false } : value,
		);
		await expect(
			advanceBoatRecipe(f.client, f.input, f.state, f.at),
		).rejects.toThrow("unacknowledged");
		expect(f.api.writeFile).toHaveBeenCalledTimes(2);
		expect(f.state.artifactsUploaded).toBeUndefined();
	});
	test("acknowledgement getters are not evaluated or reflected in errors", () => {
		const request = {
				path: "/home/user/PUBLIC",
				content: "PUBLIC-private-marker",
				encoding: "utf8" as const,
			},
			value = ack(request);
		let getters = 0;
		Object.defineProperty(value, "ok", {
			get() {
				getters++;
				throw Error(request.content);
			},
		});
		expect(() =>
			assertBoatRecipeWriteAck(value, request.path, "utf8", request.content),
		).toThrow(/^boat_recipe_file_write_unacknowledged$/);
		expect(getters).toBe(0);
	});
	for (const action of ["artifact-upload", "setup-start"] as const) {
		test(`maintenance ${action} preserves durable unknown and never acknowledges a negative SDK result`, async () => {
			const f = fixture((value) => ({ ...value, ok: false, success: false }));
			let durable: BoatRecipeState = {
				...f.state,
				artifactsStaged: action === "setup-start",
			};
			const checkpoints: BoatRecipeState[] = [];
			const result = await maintainBoatRecipe(
				f.client,
				f.input,
				durable,
				action,
				{
					expiresAt: f.state.acceptedAt + 600000,
					leaseUntil: f.at + 60000,
					clock: () => f.at,
					assertCurrent: async () => {},
					checkpoint: async (next) => {
						durable = structuredClone(next);
						checkpoints.push(durable);
					},
				},
			);
			expect(result.status).toBe("unknown");
			expect(durable.maintenance?.status).toBe("unknown");
			expect(durable.maintenance?.acknowledgedArtifacts).toEqual([]);
			expect(durable.maintenance?.gateReleased).toBe(false);
			expect(durable.setupGateReleased).toBeUndefined();
			expect(durable.artifactsUploaded).toBeUndefined();
			expect(f.api.writeFile).toHaveBeenCalledTimes(1);
			expect(checkpoints[0].maintenance?.status).toBe("intent");
			expect(f.api.saveNamedSnapshot).not.toHaveBeenCalled();
		});
	}
	test("canonical expected path is exact; generic SDK success is not an acknowledgement", () => {
		const value = ack({
			path: BOAT_RECIPE_ARTIFACT_DIR + "/.ready",
			content: "ready",
			encoding: "utf8",
		});
		expect(() =>
			assertBoatRecipeWriteAck(value, "/tmp/other", "utf8", "ready"),
		).toThrow("unacknowledged");
	});
	test("artifact and marker uploads accept the provider home-relative acknowledgement", async () => {
		const f = fixture((value) => ({
			...value,
			path: value.path.startsWith("/home/user/")
				? value.path.slice("/home/user/".length)
				: value.path,
		}));
		const next = await advanceBoatRecipe(f.client, f.input, f.state, f.at);
		expect(next.artifactsUploaded).toBe(true);
		expect(f.api.writeFile).toHaveBeenCalledTimes(5);
	});
}
describe("native recipe SDK file-write acknowledgement barrier", writeAckTests);
