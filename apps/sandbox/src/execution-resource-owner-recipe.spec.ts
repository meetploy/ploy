import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	assertManagedResourceOwnerTemplate,
	makeResourceOwnerCertification,
	resourceOwnerProjectionFromFacts,
} from "@meetploy/sandbox-core/resource-owner";
import { resourceOwnerFixture } from "@meetploy/sandbox-core/testing/resource-owner";

import { boatRecipeProvenance, planBoatSetupRecipe } from "./boat-recipe.js";
import {
	readNativeResourceOwnerSelection,
	readResourceOwnerCertification,
} from "./execution-resource-owner-certification.js";

import type { BoatRecipeState } from "./boat-recipe.js";

const mocks = vi.hoisted(() => ({
	facts: vi.fn(),
	operation: vi.fn(),
	create: vi.fn(),
	me: vi.fn(),
	organizations: vi.fn(),
	snapshot: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	pool: { PUBLIC: true },
	db: { query: { sandboxRecipeOperation: { findFirst: mocks.operation } } },
}));
vi.mock("@meetploy/db/resource-owner-scope", () => ({
	readResourceOwnerDatabaseSnapshot: mocks.facts,
}));
vi.mock("./boat-runtime.js", () => ({ createBoatApi: mocks.create }));

function fixture() {
	const f = resourceOwnerFixture();
	const content = "export {};\n";
	const digest = (value: string) =>
		`sha256:${createHash("sha256").update(value).digest("hex")}`;
	const recipe = {
		sourceKind: "boat-setup" as const,
		organizationId: f.grant.organizationId,
		projectId: f.grant.projectId,
		operationId: "PUBLIC-operation",
		setupScript: "true\n",
		sourceDigest: digest("true\n"),
		runtimeBundleDigest: digest(content),
		cliVersions: { "PUBLIC-runtime": "1" },
		artifacts: [
			{
				name: "runtime.mjs",
				contentBase64: Buffer.from(content).toString("base64"),
				sha256: digest(content),
			},
		],
		boatOrg: "personal",
	};
	const state: BoatRecipeState = {
		...planBoatSetupRecipe(recipe, 0),
		phase: "ready" as const,
		sandboxId: "PUBLIC-builder",
		snapshotId: "PUBLIC-snapshot",
		machineDeleted: true,
	};
	const provenance = boatRecipeProvenance(recipe, state);
	f.grant.native.organizationId = f.grant.native.accountId;
	f.grant.native.templateName = provenance.templateName;
	const facts = {
		...f.facts,
		policy: {
			...f.facts.policy,
			templateName: provenance.templateName,
			provenance: { ...f.facts.policy.provenance, ...provenance },
		},
	};
	const row = {
		id: recipe.operationId,
		organizationId: recipe.organizationId,
		projectId: recipe.projectId,
		phase: "ready",
		recipeHash: state.recipeHash,
		sourceDigest: recipe.sourceDigest,
		recipe,
		state,
		expiresAt: new Date(1),
	};
	return {
		facts,
		grant: f.grant,
		row,
		scope: {
			organizationId: recipe.organizationId,
			projectId: recipe.projectId,
		},
	};
}
let f: ReturnType<typeof fixture>;
function snapshot() {
	return {
		ok: true,
		snapshot: {
			name: f.grant.native.templateName,
			status: "ready",
			snapshotId: f.grant.native.templateSnapshotId,
			sourceSandboxId: f.row.state.sandboxId,
		},
	};
}
function me() {
	return {
		ok: true,
		user: {
			id: f.grant.native.accountId,
			accountStatus: "active",
			suspended: false,
			closed: false,
		},
	};
}
beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("BOAT_ORG", undefined);
	f = fixture();
	mocks.facts.mockImplementation(async () => structuredClone(f.facts));
	mocks.operation.mockImplementation(async () => structuredClone(f.row));
	mocks.me.mockImplementation(async () => me());
	mocks.organizations.mockImplementation(async () => ({
		ok: true,
		orgs: [
			{
				id: f.grant.native.accountId,
				name: "PUBLIC-owner",
				type: "personal",
				role: "owner",
				active: false,
			},
			{
				id: "team_PUBLIC",
				name: "personal",
				type: "org",
				role: "owner",
				active: true,
			},
		],
	}));
	mocks.snapshot.mockImplementation(async () => snapshot());
	mocks.create.mockReturnValue({
		me: mocks.me,
		listOrganizations: mocks.organizations,
		getNamedSnapshot: mocks.snapshot,
	});
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("approved scoped recipe namespace, PUBLIC SYNTHETIC observations only", () => {
	it("discovers an inactive personal owner from a completed expired/cleaned builder, never the active team or a name collision", async () => {
		const result = await readNativeResourceOwnerSelection(f.scope);
		expect(result.native).toEqual({
			accountId: f.grant.native.accountId,
			organizationId: f.grant.native.accountId,
		});
		expect(mocks.operation).toHaveBeenCalledTimes(2);
		expect(mocks.operation.mock.calls[0][0]).toMatchObject({
			where: { id: f.row.id, ...f.scope, phase: "ready" },
		});
		expect(JSON.stringify(result)).not.toContain("setupScript");
	});
	it("certifies the actual grant under the same scoped personal identity", async () => {
		const result = await readResourceOwnerCertification(f.scope);
		expect(result.projection.native.organizationId).toBe(
			f.grant.native.accountId,
		);
		expect(mocks.operation).toHaveBeenCalledTimes(2);
	});
	it("accepts an exact stable observed org ID without changing global configuration", async () => {
		f.row.recipe.boatOrg = "team_PUBLIC";
		const state = {
			...planBoatSetupRecipe(f.row.recipe, 0),
			phase: "ready" as const,
			sandboxId: "PUBLIC-builder",
			snapshotId: "PUBLIC-snapshot",
			machineDeleted: true,
		};
		f.row.state = state;
		f.row.recipeHash = state.recipeHash;
		f.facts.policy.templateName = state.templateName;
		f.grant.native.templateName = state.templateName;
		f.facts.policy.provenance = {
			...f.facts.policy.provenance,
			...boatRecipeProvenance(f.row.recipe, state),
		};
		const result = await readNativeResourceOwnerSelection(f.scope);
		expect(result.native.organizationId).toBe("team_PUBLIC");
		expect(process.env.BOAT_ORG).toBeUndefined();
	});
	it.each([
		"missing",
		"row-org",
		"row-project",
		"row-operation",
		"phase",
		"recipe-org",
		"recipe-project",
		"recipe-operation",
		"row-hash",
		"row-source",
		"state-hash",
		"state-template",
		"state-snapshot",
		"state-phase",
		"policy-source",
		"policy-hash",
		"policy-operation",
		"policy-source-sandbox",
		"script",
		"artifact",
	])("denies %s before any SDK observation", async (kind) => {
		if (kind === "missing") {
			mocks.operation.mockResolvedValue(undefined);
		}
		if (kind === "row-org") {
			f.row.organizationId = "OTHER";
		}
		if (kind === "row-project") {
			f.row.projectId = "OTHER";
		}
		if (kind === "row-operation") {
			f.row.id = "OTHER";
		}
		if (kind === "phase") {
			f.row.phase = "setup";
		}
		if (kind === "recipe-org") {
			f.row.recipe.organizationId = "OTHER";
		}
		if (kind === "recipe-project") {
			f.row.recipe.projectId = "OTHER";
		}
		if (kind === "recipe-operation") {
			f.row.recipe.operationId = "OTHER";
		}
		if (kind === "row-hash") {
			f.row.recipeHash = `sha256:${"e".repeat(64)}`;
		}
		if (kind === "row-source") {
			f.row.sourceDigest = `sha256:${"e".repeat(64)}`;
		}
		if (kind === "state-hash") {
			f.row.state.recipeHash = `sha256:${"e".repeat(64)}`;
		}
		if (kind === "state-template") {
			f.row.state.templateName = "OTHER";
		}
		if (kind === "state-snapshot") {
			f.row.state.snapshotId = "OTHER";
		}
		if (kind === "state-phase") {
			f.row.state.phase = "setup" as "ready";
		}
		if (kind === "policy-source") {
			f.facts.policy.provenance.sourceDigest = "OTHER";
		}
		if (kind === "policy-hash") {
			f.facts.policy.provenance.recipeHash = `sha256:${"e".repeat(64)}`;
		}
		if (kind === "policy-operation") {
			f.facts.policy.provenance.operationId = "OTHER";
		}
		if (kind === "policy-source-sandbox") {
			f.facts.policy.provenance.sourceSandboxId = "OTHER";
		}
		if (kind === "script") {
			f.row.recipe.setupScript = "changed\n";
		}
		if (kind === "artifact") {
			f.row.recipe.artifacts[0].contentBase64 =
				Buffer.from("changed").toString("base64");
		}
		await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		expect(mocks.me).not.toHaveBeenCalled();
	});
	it.each([
		"wrong-personal-id",
		"duplicate",
		"member",
		"missing-type",
		"missing",
		"name-only",
		"snapshot-source",
		"snapshot-id",
		"snapshot-name",
	])("denies native %s", async (kind) => {
		if (
			[
				"wrong-personal-id",
				"duplicate",
				"member",
				"missing-type",
				"missing",
				"name-only",
			].includes(kind)
		) {
			mocks.organizations.mockImplementation(async () => ({
				ok: true,
				orgs:
					kind === "missing"
						? []
						: [
								{
									id:
										kind === "wrong-personal-id"
											? "OTHER"
											: f.grant.native.accountId,
									name: "personal",
									type: kind === "missing-type" ? undefined : "personal",
									role: kind === "member" ? "member" : "owner",
								},
								...(kind === "duplicate"
									? [
											{
												id: f.grant.native.accountId,
												name: "OTHER",
												type: "personal",
												role: "owner",
											},
										]
									: []),
							],
			}));
		}
		if (kind === "name-only") {
			f.row.recipe.boatOrg = "PUBLIC-name";
			const state = { ...f.row.state, ...planBoatSetupRecipe(f.row.recipe, 0) };
			state.phase = "ready";
			f.row.state = state;
			f.row.recipeHash = state.recipeHash;
			f.facts.policy.templateName = state.templateName;
			f.grant.native.templateName = state.templateName;
			f.facts.policy.provenance = {
				...f.facts.policy.provenance,
				...boatRecipeProvenance(f.row.recipe, state),
			};
		}
		if (kind.startsWith("snapshot-")) {
			mocks.snapshot.mockImplementation(async () => ({
				ok: true,
				snapshot: {
					...snapshot().snapshot,
					...(kind === "snapshot-source"
						? { sourceSandboxId: "OTHER" }
						: kind === "snapshot-id"
							? { snapshotId: "OTHER" }
							: { name: "OTHER" }),
				},
			}));
		}
		await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
	});
	it.each(["operation", "facts", "env", "env-empty"])(
		"rejects %s drift during native observation",
		async (kind) => {
			mocks.snapshot.mockImplementation(async () => {
				const result = snapshot();
				if (kind === "operation") {
					f.row.state.machineDeleted = false;
				}
				if (kind === "facts") {
					f.facts.policy.revision++;
				}
				if (kind === "env") {
					process.env.BOAT_ORG = "PUBLIC-retarget";
				}
				if (kind === "env-empty") {
					process.env.BOAT_ORG = "";
				}
				return result;
			});
			await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
				"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
			);
		},
	);
	it.each(["", "  ", "unknown"])(
		"does not fall back from defined invalid global %j",
		async (raw) => {
			vi.stubEnv("BOAT_ORG", raw);
			await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
				"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
			);
			expect(mocks.operation).not.toHaveBeenCalled();
		},
	);
	it("keeps explicit configured names on the original path without consulting recipe fallback", async () => {
		vi.stubEnv("BOAT_ORG", "PUBLIC-owner");
		mocks.operation.mockResolvedValue(undefined);
		await expect(
			readNativeResourceOwnerSelection(f.scope),
		).resolves.toMatchObject({
			native: { organizationId: f.grant.native.accountId },
		});
		expect(mocks.operation).not.toHaveBeenCalled();
	});
	it("rejects extra public namespace selectors before reading authoritative facts", async () => {
		await expect(
			readNativeResourceOwnerSelection({
				...f.scope,
				boatOrg: "personal",
				operationId: f.row.id,
			}),
		).rejects.toThrow("RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE");
		expect(mocks.facts).not.toHaveBeenCalled();
	});
	it("cannot continue to SDK after a late operation database read", async () => {
		vi.useFakeTimers();
		vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), milliseconds);
			return controller.signal;
		});
		let release!: (row: typeof f.row) => void;
		mocks.operation.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const run = readNativeResourceOwnerSelection(f.scope);
		const rejected = expect(run).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		await vi.advanceTimersByTimeAsync(5000);
		await rejected;
		release(structuredClone(f.row));
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.me).not.toHaveBeenCalled();
	});
});
async function existingExplicitGlobalBaseline() {
	vi.stubEnv("BOAT_ORG", "PUBLIC-owner");
	const original = resourceOwnerFixture();
	expect(() =>
		assertManagedResourceOwnerTemplate(original.facts.policy),
	).not.toThrow();
	expect(() =>
		makeResourceOwnerCertification(
			resourceOwnerProjectionFromFacts(original.facts, original.grant),
			Date.now(),
		),
	).not.toThrow();
	try {
		await readNativeResourceOwnerSelection(f.scope);
	} catch {
		throw Error(
			`PUBLIC SYNTHETIC baseline stages facts=${mocks.facts.mock.calls.length} operation=${mocks.operation.mock.calls.length} create=${mocks.create.mock.calls.length} me=${mocks.me.mock.calls.length} orgs=${mocks.organizations.mock.calls.length} snapshot=${mocks.snapshot.mock.calls.length}`,
		);
	}
	expect(mocks.facts).toHaveBeenCalledTimes(2);
	expect(mocks.operation).not.toHaveBeenCalled();
}
it(
	"retains an independently valid explicit-global baseline and uses only mocked readers",
	existingExplicitGlobalBaseline,
);
function scopedNamespaceRaceTests() {
	it("rejects name-only adoption even when a different owner org has that exact name", async () => {
		f.row.recipe.boatOrg = "PUBLIC-name";
		const state = {
			...planBoatSetupRecipe(f.row.recipe, 0),
			phase: "ready" as const,
			sandboxId: "PUBLIC-builder",
			snapshotId: "PUBLIC-snapshot",
			machineDeleted: true,
		};
		f.row.state = state;
		f.row.recipeHash = state.recipeHash;
		f.facts.policy.templateName = state.templateName;
		f.facts.policy.provenance = {
			...f.facts.policy.provenance,
			...boatRecipeProvenance(f.row.recipe, state),
		};
		mocks.organizations.mockResolvedValue({
			ok: true,
			orgs: [
				{ id: "team_PUBLIC", name: "PUBLIC-name", type: "org", role: "owner" },
			],
		});
		await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		expect(mocks.organizations).toHaveBeenCalledOnce();
		expect(mocks.snapshot).not.toHaveBeenCalled();
	});
	it("does not turn a personal observation into a grant for another native organization", async () => {
		f.grant.native.organizationId = "team_OTHER";
		await expect(readResourceOwnerCertification(f.scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		expect(mocks.snapshot).toHaveBeenCalledOnce();
	});
	it.each([
		"missing-source",
		"runtime-digest",
		"cli-versions",
		"execution-limits",
		"scope",
		"source-state",
	])(
		"rejects additional approved provenance mismatch %s before SDK",
		async (kind) => {
			if (kind === "missing-source") {
				Reflect.deleteProperty(f.facts.policy.provenance, "sourceSandboxId");
			}
			if (kind === "runtime-digest") {
				f.facts.policy.provenance.approvedRuntimeBundleDigest =
					"sha256:" + "e".repeat(64);
			}
			if (kind === "cli-versions") {
				f.facts.policy.provenance.approvedCliVersions = { OTHER: "1" };
			}
			if (kind === "execution-limits") {
				Reflect.set(
					f.facts.policy.provenance.executionLimits,
					"ttlSeconds",
					601,
				);
			}
			if (kind === "scope") {
				f.facts.policy.provenance.organizationId = "OTHER";
			}
			if (kind === "source-state") {
				f.row.state.sandboxId = "OTHER";
			}
			await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
				"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
			);
			expect(mocks.me).not.toHaveBeenCalled();
		},
	);
	it.each(["wall", "monotonic", "nonfinite", "global-raw"])(
		"rejects %s drift after the first provider observation with no further SDK calls",
		async (kind) => {
			if (kind === "global-raw") {
				vi.stubEnv("BOAT_ORG", "PUBLIC-owner");
			}
			mocks.me.mockImplementation(async () => {
				const result = me();
				if (kind === "wall") {
					vi.spyOn(Date, "now").mockReturnValue(0);
				}
				if (kind === "monotonic") {
					vi.spyOn(performance, "now").mockReturnValue(-1);
				}
				if (kind === "nonfinite") {
					vi.spyOn(performance, "now").mockReturnValue(Number.NaN);
				}
				if (kind === "global-raw") {
					process.env.BOAT_ORG = " PUBLIC-owner";
				}
				return result;
			});
			await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
				"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
			);
			expect(mocks.organizations).not.toHaveBeenCalled();
		},
	);
	it("cannot continue after the initial facts query resolves past the original window", async () => {
		vi.useFakeTimers();
		vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), milliseconds);
			return controller.signal;
		});
		let release!: (facts: typeof f.facts) => void;
		mocks.facts.mockReturnValue(
			new Promise((resolve) => {
				release = resolve;
			}),
		);
		const operation = readNativeResourceOwnerSelection(f.scope);
		const rejected = expect(operation).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		await vi.advanceTimersByTimeAsync(5000);
		await rejected;
		release(structuredClone(f.facts));
		await vi.advanceTimersByTimeAsync(0);
		expect(mocks.operation).not.toHaveBeenCalled();
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("rejects malformed persisted source sandbox identities before provider observation", async () => {
		Reflect.set(f.row.state, "sandboxId", 42);
		Reflect.set(f.facts.policy.provenance, "sourceSandboxId", 42);
		await expect(readNativeResourceOwnerSelection(f.scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		expect(mocks.me).not.toHaveBeenCalled();
	});
	it("allows scoped owner discovery before grant approval but cannot issue a certificate", async () => {
		Reflect.deleteProperty(
			f.facts.policy.provenance,
			"executionResourceOwnerGrant",
		);
		Reflect.set(f.facts, "membership", null);
		await expect(
			readNativeResourceOwnerSelection(f.scope),
		).resolves.toMatchObject({
			native: {
				accountId: f.grant.native.accountId,
				organizationId: f.grant.native.accountId,
			},
		});
		mocks.create.mockClear();
		await expect(readResourceOwnerCertification(f.scope)).rejects.toThrow(
			"RESOURCE_OWNER_CERTIFICATION_UNAVAILABLE",
		);
		expect(mocks.create).not.toHaveBeenCalled();
	});
}
describe(
	"scoped namespace authority and original-window races",
	scopedNamespaceRaceTests,
);
