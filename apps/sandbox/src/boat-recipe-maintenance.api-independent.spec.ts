import { afterEach, describe, expect, test, vi } from "vitest";

import {
	performRecipeMaintenance,
	readRecipeMaintenance,
} from "./boat-recipe-maintenance-store.js";
import { maintainBoatRecipe } from "./boat-recipe-maintenance.js";
import { planBoatSetupRecipe, sha256 } from "./boat-recipe.js";

import type { BoatRecipeState } from "./boat-recipe.js";
import type { BoatRecipeMaintenanceAction } from "@meetploy/shared";

const database = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<Record<string, unknown>>()),
	pool: { query: database.query },
}));

const PRIVATE = "SYNTHETIC_PRIVATE_INDEPENDENT_DO_NOT_EXPORT";
function fixture() {
	let clock = Date.now();
	const calls: string[] = [],
		checkpoints: BoatRecipeState[] = [];
	const content = new Map([
		["setup-boat.sh", "fixture setup"],
		["runtime-bundle.mjs", "fixture runtime"],
		["runtime-manifest.json", "fixture manifest"],
		["cli-versions.json", "fixture versions"],
	]);
	const recipe = {
		sourceKind: "boat-setup" as const,
		operationId: "independent-op",
		organizationId: "independent-org",
		projectId: "independent-project",
		boatOrg: PRIVATE,
		setupScript: "printf approved",
		sourceDigest: sha256("printf approved"),
		runtimeBundleDigest: sha256("fixture runtime"),
		cliVersions: { fixture: "1.0.0" },
		artifacts: [...content].map(([name, value]) => ({
			name,
			sha256: sha256(value),
			contentBase64: Buffer.from(value).toString("base64"),
		})),
	};
	let state: BoatRecipeState = {
		...planBoatSetupRecipe(recipe, clock - 300000),
		phase: "setup",
		sandboxId: "bx_independent_existing",
	};
	const api = {
		create: vi.fn(async () => {
			calls.push("FORBIDDEN:create");
			throw Error(PRIVATE);
		}),
		get: vi.fn(async () => {
			calls.push("get");
			return {
				sandbox: {
					id: "bx_independent_existing",
					state: "running",
					setupStatus: "running",
					setupExitCode: 0,
					holdsCreatorLogins: false,
					setupOutput: PRIVATE,
				},
			};
		}),
		writeFile: vi.fn(async (input: unknown): Promise<unknown> => {
			calls.push("write");
			return acknowledgedWrite(input);
		}),
		getNamedSnapshot: vi.fn(async () => {
			calls.push("FORBIDDEN:getNamedSnapshot");
			throw Error(PRIVATE);
		}),
		saveNamedSnapshot: vi.fn(async () => {
			calls.push("FORBIDDEN:saveNamedSnapshot");
			throw Error(PRIVATE);
		}),
		delete: vi.fn(async () => {
			calls.push("FORBIDDEN:delete");
			throw Error(PRIVATE);
		}),
		resume: vi.fn(async () => {
			calls.push("FORBIDDEN:resume");
			throw Error(PRIVATE);
		}),
	};
	const context = {
		expiresAt: clock + 300000,
		leaseUntil: clock + 60000,
		clock: () => clock,
		assertCurrent: vi.fn(async () => {
			calls.push("fence");
		}),
		checkpoint: vi.fn(async (next: BoatRecipeState) => {
			calls.push("checkpoint");
			state = structuredClone(next);
			checkpoints.push(state);
		}),
	};
	const run = async (action: BoatRecipeMaintenanceAction) => {
		try {
			const result = await maintainBoatRecipe(
				api as never,
				recipe,
				state,
				action,
				context,
			);
			state = result.state;
			return { result, error: null };
		} catch (error) {
			return { result: null, error };
		}
	};
	return {
		api,
		recipe,
		calls,
		checkpoints,
		context,
		run,
		state: () => state,
		advance: (ms: number) => {
			clock += ms;
		},
		intent: () =>
			Object.values(state).find(
				(value) =>
					value &&
					typeof value === "object" &&
					"action" in value &&
					"acknowledgedArtifacts" in value,
			) as
				| { status?: string; action?: string; gateReleased?: boolean }
				| undefined,
	};
}
function noForbidden(f: ReturnType<typeof fixture>) {
	expect(f.calls.filter((value) => value.startsWith("FORBIDDEN:"))).toEqual([]);
}
afterEach(() => vi.restoreAllMocks());

describe("independent server lease, effect and durable ambiguity boundaries", () => {
	test(
		"normal upload stages exactly four stored artifacts, never ready or snapshot",
		uploadIsIsolated,
	);
	test(
		"already-done asynchronous guest never fabricates an unstaged upload success or snapshot",
		asyncDoneIsNotAnActionAck,
	);
	test(
		"only explicit setup-start writes ready after durable start intent",
		readyHasOwnIntent,
	);
	test(
		"unacknowledged intent persistence prevents every provider write",
		durableIntentFirst,
	);
	test(
		"lease expiry after one acknowledged artifact blocks another write",
		leaseExpiresAfterWrite,
	);
	test(
		"allocation expiry after one acknowledged artifact blocks another write",
		allocationExpiresAfterWrite,
	);
	test(
		"lost lease after one await fences off next artifact and ready",
		leaseFenceAfterAwait,
	);
	test(
		"unknown write remains sticky under fresh lease and observation",
		unknownIsNotFreshCasSuccess,
	);
	test(
		"typed observation is exactly one existing-bx GET, even when done",
		observeHasNoMutation,
	);
	test(
		"creator-login retention cannot become a false safe flag",
		creatorLoginIsNotSafe,
	);
	test("expired bounds deny all provider interactions", expiredBeforeIo);
	test(
		"stored bytes cannot be substituted under existing recipe hash",
		changedBytesCannotBeUploaded,
	);
	test(
		"unknown runtime action can never fall through to ready release",
		unknownActionCannotStart,
	);
	test(
		"every SDK budget is capped by remaining original lease and allocation",
		sdkBudgetIsRemainingBudget,
	);
});
async function uploadIsIsolated() {
	const f = fixture(),
		out = await f.run("artifact-upload");
	expect(out.error).toBeNull();
	expect(out.result?.status).toBe("complete");
	expect(f.api.writeFile).toHaveBeenCalledTimes(4);
	for (const call of f.api.writeFile.mock.calls) {
		expect(JSON.stringify(call)).not.toContain(".ready");
	}
	noForbidden(f);
	expect(f.calls.indexOf("checkpoint")).toBeLessThan(f.calls.indexOf("write"));
	expect(f.checkpoints.length).toBeGreaterThanOrEqual(5);
}
async function asyncDoneIsNotAnActionAck() {
	const f = fixture();
	f.api.get.mockResolvedValue({
		sandbox: {
			id: "bx_independent_existing",
			state: "running",
			setupStatus: "done",
			setupExitCode: 0,
			holdsCreatorLogins: false,
			setupOutput: PRIVATE,
		},
	} as never);
	const out = await f.run("artifact-upload");
	noForbidden(f);
	for (const call of f.api.writeFile.mock.calls) {
		expect(JSON.stringify(call)).not.toContain(".ready");
	}
	if (!f.state().artifactsStaged) {
		expect(out.result?.status).not.toBe("complete");
	}
}
async function readyHasOwnIntent() {
	const f = fixture();
	expect((await f.run("artifact-upload")).error).toBeNull();
	f.api.writeFile.mockClear();
	f.calls.length = 0;
	f.api.writeFile.mockImplementation(async (input: unknown) => {
		expect(f.intent()?.action).toBe("setup-start");
		expect(f.intent()?.status).toBe("intent");
		expect(f.calls).toContain("checkpoint");
		f.calls.push("write");
		expect(JSON.stringify(input)).toContain("/.ready");
	});
	const out = await f.run("setup-start");
	expect(out.error).toBeNull();
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	noForbidden(f);
}
async function durableIntentFirst() {
	const f = fixture();
	f.context.checkpoint.mockRejectedValue(Error(PRIVATE));
	await f.run("artifact-upload");
	expect(f.api.writeFile).not.toHaveBeenCalled();
	expect(f.api.get.mock.calls.length).toBeLessThanOrEqual(1);
	noForbidden(f);
}
async function leaseExpiresAfterWrite() {
	const f = fixture();
	f.api.writeFile.mockImplementation(async () => {
		f.calls.push("write");
		f.advance(60001);
	});
	await f.run("artifact-upload");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	noForbidden(f);
}
async function allocationExpiresAfterWrite() {
	const f = fixture();
	f.api.writeFile.mockImplementation(async () => {
		f.calls.push("write");
		f.advance(300001);
	});
	await f.run("artifact-upload");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	noForbidden(f);
}
async function leaseFenceAfterAwait() {
	const f = fixture();
	let lost = false;
	f.context.assertCurrent.mockImplementation(async () => {
		if (lost) {
			throw Error(PRIVATE);
		}
		f.calls.push("fence");
	});
	f.api.writeFile.mockImplementation(async () => {
		f.calls.push("write");
		lost = true;
	});
	await f.run("artifact-upload");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	noForbidden(f);
}
async function unknownIsNotFreshCasSuccess() {
	const f = fixture();
	f.api.writeFile.mockImplementation(async () => {
		f.calls.push("write");
		throw Error(PRIVATE);
	});
	await f.run("artifact-upload");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	expect(f.intent()?.status).toBe("unknown");
	const before = f.api.writeFile.mock.calls.length;
	f.context.leaseUntil += 60000;
	await f.run("artifact-upload");
	expect(f.api.writeFile).toHaveBeenCalledTimes(before);
	f.api.get.mockResolvedValue({
		sandbox: {
			id: "bx_independent_existing",
			state: "running",
			setupStatus: "done",
			setupExitCode: 0,
			holdsCreatorLogins: false,
			setupOutput: PRIVATE,
		},
	} as never);
	const observed = await f.run("setup-observe");
	expect(f.intent()?.status).toBe("unknown");
	expect(observed.result?.status).not.toBe("complete");
	expect(JSON.stringify(observed.result)).not.toContain(PRIVATE);
	noForbidden(f);
}
async function observeHasNoMutation() {
	const f = fixture();
	f.api.get.mockResolvedValue({
		sandbox: {
			id: "bx_independent_existing",
			state: "running",
			setupStatus: "done",
			setupExitCode: 0,
			holdsCreatorLogins: false,
			setupOutput: PRIVATE,
		},
	} as never);
	const out = await f.run("setup-observe");
	expect(out.error).toBeNull();
	expect(f.api.get).toHaveBeenCalledTimes(1);
	expect(f.api.writeFile).not.toHaveBeenCalled();
	noForbidden(f);
	expect(JSON.stringify(out.result)).not.toContain(PRIVATE);
}
async function creatorLoginIsNotSafe() {
	const f = fixture();
	f.api.get.mockResolvedValue({
		sandbox: {
			id: "bx_independent_existing",
			state: "running",
			setupStatus: "done",
			setupExitCode: 0,
			holdsCreatorLogins: true,
			setupOutput: PRIVATE,
		},
	} as never);
	const out = await f.run("setup-observe");
	expect(out.result?.observation?.holdsCreatorLogins).not.toBe(false);
	expect(JSON.stringify(out.result)).not.toContain(PRIVATE);
}
async function expiredBeforeIo() {
	const f = fixture();
	f.context.leaseUntil = f.context.clock() - 1;
	await f.run("artifact-upload");
	expect(f.api.writeFile).not.toHaveBeenCalled();
	expect(f.api.get).not.toHaveBeenCalled();
}
async function changedBytesCannotBeUploaded() {
	const f = fixture();
	f.recipe.artifacts[0].contentBase64 = Buffer.from(PRIVATE).toString("base64");
	await f.run("artifact-upload");
	expect(f.api.writeFile).not.toHaveBeenCalled();
	expect(f.api.get).not.toHaveBeenCalled();
}
async function unknownActionCannotStart() {
	const f = fixture();
	expect((await f.run("artifact-upload")).error).toBeNull();
	f.api.writeFile.mockClear();
	await f.run("snapshot-save" as BoatRecipeMaintenanceAction);
	expect(f.api.writeFile).not.toHaveBeenCalled();
	noForbidden(f);
}
async function sdkBudgetIsRemainingBudget() {
	const f = fixture(),
		durations: number[] = [];
	f.context.leaseUntil = f.context.clock() + 1200;
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		durations.push(ms);
		return new AbortController().signal;
	});
	await f.run("artifact-upload");
	expect(durations.length).toBeGreaterThan(0);
	expect(durations.every((ms) => ms > 0 && ms <= 1200)).toBe(true);
	noForbidden(f);
}
async function unknownActionCannotSkipStaging() {
	const f = fixture();
	await f.run("snapshot-save" as BoatRecipeMaintenanceAction);
	expect(f.api.writeFile).not.toHaveBeenCalled();
	expect(f.api.get).not.toHaveBeenCalled();
	expect(f.checkpoints).toHaveLength(0);
	noForbidden(f);
}
test(
	"unknown core action is rejected before reading provider or bypassing unstaged .ready permission",
	unknownActionCannotSkipStaging,
);
function storeFixture() {
	const f = fixture(),
		now = f.context.clock(),
		expiry = now + 300000,
		queries: { text: string; values: unknown[] }[] = [],
		updates: string[] = [];
	let version = 100;
	const row = {
		id: f.recipe.operationId,
		organizationId: f.recipe.organizationId,
		projectId: f.recipe.projectId,
		idempotencyKey: "independent-key",
		recipeHash: f.state().recipeHash,
		sourceDigest: f.recipe.sourceDigest,
		recipe: f.recipe,
		state: structuredClone(f.state()),
		phase: "setup",
		errorCode: null,
		leaseOwner: null as string | null,
		leaseUntil: null as Date | null,
		expiresAt: new Date(expiry),
		createdAt: new Date(now),
		updatedAt: new Date(now),
		casToken: "v1:100",
		exactExpiresAt: new Date(expiry).toISOString().replace(".000Z", ".000000Z"),
	};
	row.exactExpiresAt = new Date(expiry).toISOString().slice(0, -1) + "000Z";
	database.query.mockReset();
	database.query.mockImplementation(
		async (
			query: string | { text: string; values?: unknown[] },
			boundValues?: unknown[],
		) => {
			const text = typeof query === "string" ? query : query.text,
				values =
					typeof query === "string"
						? (boundValues ?? [])
						: (query.values ?? []);
			queries.push({ text, values });
			if (text.startsWith("SELECT")) {
				return { rows: [structuredClone(row)] };
			}
			expect(text).toMatch(/^UPDATE sandbox_recipe_operation/);
			expect(values[4]).toBe(row.casToken);
			if (text.includes("SET lease_owner=$4")) {
				row.leaseOwner = values[3] as string;
				row.leaseUntil = new Date(now + 60000);
			} else {
				expect(row.leaseOwner).toBe(values[3]);
				row.state = JSON.parse(values[5] as string);
				if (text.includes("lease_owner=NULL")) {
					row.leaseOwner = null;
					row.leaseUntil = null;
				}
			}
			row.casToken = "v1:" + String(++version);
			updates.push(row.casToken);
			return { rows: [structuredClone(row)] };
		},
	);
	vi.stubEnv("BOAT_ORG", PRIVATE);
	const scope = {
		organizationId: f.recipe.organizationId,
		projectId: f.recipe.projectId,
		operationId: f.recipe.operationId,
	};
	const pins = {
		organizationId: scope.organizationId,
		confirmation: scope.projectId,
		expectedPhase: "setup" as const,
		expectedRecipeHash: row.recipeHash,
		expectedSourceDigest: row.sourceDigest,
		expectedSandboxId: row.state.sandboxId!,
		expectedExpiresAt: row.exactExpiresAt,
		expectedCasToken: row.casToken,
	};
	return {
		...f,
		row,
		scope,
		pins,
		queries,
		updates,
		mutateVersion: () => {
			row.casToken = "v1:" + String(++version);
		},
	};
}
async function rawXminSurvivesFrozenClock() {
	const f = storeFixture(),
		now = f.context.clock();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	try {
		const result = await performRecipeMaintenance(
			f.api as never,
			f.scope,
			f.pins,
			"artifact-upload",
		);
		expect(f.api.writeFile).toHaveBeenCalledTimes(4);
		expect(result.maintenance.casToken).toBe(f.row.casToken);
		expect(result.maintenance.casToken).not.toBe(f.pins.expectedCasToken);
		expect(new Set(f.updates).size).toBe(f.updates.length);
		expect(f.updates.length).toBeGreaterThanOrEqual(7);
		expect(f.row.updatedAt.getTime()).toBe(now);
		noForbidden(f);
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
async function concurrentVersionStopsAfterAwait() {
	const f = storeFixture();
	f.api.writeFile.mockImplementation(async () => {
		f.calls.push("write");
		f.mutateVersion();
	});
	try {
		await expect(
			performRecipeMaintenance(
				f.api as never,
				f.scope,
				f.pins,
				"artifact-upload",
			),
		).rejects.toThrow();
		expect(f.api.writeFile).toHaveBeenCalledTimes(1);
		expect(f.row.state.maintenance?.status).toBe("intent");
		f.row.leaseOwner = null;
		f.row.leaseUntil = null;
		await expect(
			performRecipeMaintenance(
				f.api as never,
				f.scope,
				{ ...f.pins, expectedCasToken: f.row.casToken },
				"artifact-upload",
			),
		).rejects.toThrow();
		expect(f.api.writeFile).toHaveBeenCalledTimes(1);
		noForbidden(f);
	} finally {
		vi.unstubAllEnvs();
	}
}
async function authoritativeExpiryIsExplicitUtc() {
	const f = storeFixture();
	try {
		await performRecipeMaintenance(
			f.api as never,
			f.scope,
			f.pins,
			"artifact-upload",
		);
		const updates = f.queries.filter((q) => q.text.startsWith("UPDATE"));
		expect(updates.length).toBeGreaterThan(1);
		for (const q of updates) {
			const compact = q.text.toLowerCase().replace(/\s+/g, "");
			const safe = compact
				.replaceAll("clock_timestamp()attimezone'utc'", "utc_clock")
				.replaceAll("timezone('utc',clock_timestamp())", "utc_clock");
			expect(safe).not.toContain("clock_timestamp()");
		}
	} finally {
		vi.unstubAllEnvs();
	}
}
test(
	"raw xmin tokens advance on separate update transactions under frozen Date clock",
	rawXminSurvivesFrozenClock,
);
test(
	"a concurrent version change after provider await blocks next write and replay under new CAS",
	concurrentVersionStopsAfterAwait,
);
test(
	"DB expiry projection explicitly renders UTC, not session timezone with forged Z suffix",
	authoritativeExpiryIsExplicitUtc,
);
async function currentFenceIsBounded() {
	const f = fixture();
	f.context.leaseUntil = f.context.clock() + 20;
	f.context.assertCurrent.mockImplementation(() => new Promise(() => {}));
	const result = await Promise.race([
		f.run("artifact-upload"),
		new Promise<"TIMEOUT_ORACLE">((resolve) =>
			setTimeout(() => resolve("TIMEOUT_ORACLE"), 80),
		),
	]);
	expect(f.context.assertCurrent).toHaveBeenCalled();
	expect(result).not.toBe("TIMEOUT_ORACLE");
	expect(f.api.get).not.toHaveBeenCalled();
	expect(f.api.writeFile).not.toHaveBeenCalled();
}
async function intentCheckpointIsBounded() {
	const f = fixture();
	f.context.leaseUntil = f.context.clock() + 20;
	f.context.checkpoint.mockImplementation(() => new Promise(() => {}));
	const result = await Promise.race([
		f.run("artifact-upload"),
		new Promise<"TIMEOUT_ORACLE">((resolve) =>
			setTimeout(() => resolve("TIMEOUT_ORACLE"), 80),
		),
	]);
	expect(f.context.checkpoint).toHaveBeenCalled();
	expect(result).not.toBe("TIMEOUT_ORACLE");
	expect(f.api.writeFile).not.toHaveBeenCalled();
}
test(
	"hanging current-lease SQL callback is bounded by remaining original grant before provider IO",
	currentFenceIsBounded,
);
test(
	"hanging durable-intent SQL callback cannot outlive the action budget or reach a write",
	intentCheckpointIsBounded,
);
async function scopeReadRequiresActiveOrganizationAndProject() {
	const f = storeFixture();
	try {
		await readRecipeMaintenance(f.scope);
		const sql = f.queries[0].text;
		expect(sql).toMatch(/JOIN\s+organization\s+/i);
		expect(sql).not.toMatch(/p\.status\s*<>/);
		expect(f.queries[0].values).toContain("active");
	} finally {
		vi.unstubAllEnvs();
	}
}
test(
	"every authoritative lease reread rejects inactive organization and inactive project, not only deleted project",
	scopeReadRequiresActiveOrganizationAndProject,
);
async function readyFencesAfterProviderAwait() {
	const f = fixture();
	expect((await f.run("artifact-upload")).error).toBeNull();
	f.api.writeFile.mockClear();
	let lost = false;
	f.context.assertCurrent.mockImplementation(async () => {
		if (lost) {
			throw Error(PRIVATE);
		}
	});
	f.api.get.mockImplementation(async () => {
		lost = true;
		return {
			sandbox: {
				id: "bx_independent_existing",
				state: "running",
				setupStatus: "running",
				setupExitCode: 0,
				holdsCreatorLogins: false,
				setupOutput: PRIVATE,
			},
		};
	});
	await f.run("setup-start");
	expect(f.api.writeFile).not.toHaveBeenCalled();
	noForbidden(f);
}
async function readyFencesAfterDurableIntent() {
	const f = fixture();
	expect((await f.run("artifact-upload")).error).toBeNull();
	f.api.writeFile.mockClear();
	let lost = false;
	const checkpoint = f.context.checkpoint.getMockImplementation()!;
	f.context.checkpoint.mockImplementation(async (state) => {
		await checkpoint(state);
		lost = true;
	});
	f.context.assertCurrent.mockImplementation(async () => {
		if (lost) {
			throw Error(PRIVATE);
		}
	});
	await f.run("setup-start");
	expect(f.intent()?.action).toBe("setup-start");
	expect(f.intent()?.status).toBe("intent");
	expect(f.api.writeFile).not.toHaveBeenCalled();
	noForbidden(f);
}
test(
	"provider GET lease loss before setup-start prevents .ready",
	readyFencesAfterProviderAwait,
);
test(
	"lease loss after durable setup-start intent prevents .ready and preserves blocker",
	readyFencesAfterDurableIntent,
);
async function serviceInitialReadIsBounded() {
	const f = storeFixture(),
		observed: { timeout?: number } = {};
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	try {
		const query = vi.fn((config: unknown) => {
			const ms =
				config && typeof config === "object"
					? "query_timeout" in config
						? (config as { query_timeout?: number }).query_timeout
						: undefined
					: undefined;
			observed.timeout = ms;
			return new Promise((_resolve, reject) => {
				if (typeof ms === "number" && Number.isFinite(ms)) {
					setTimeout(() => reject(Error("SYNTHETIC_QUERY_TIMEOUT")), ms);
				}
			});
		});
		database.query.mockImplementation(query);
		let settled = false;
		void performRecipeMaintenance(
			f.api as never,
			f.scope,
			f.pins,
			"artifact-upload",
		).then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await vi.advanceTimersByTimeAsync(20001);
		expect(query).toHaveBeenCalled();
		expect(settled).toBe(true);
		expect(f.api.get).not.toHaveBeenCalled();
		expect(f.api.writeFile).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
async function serviceLateClaimIsBounded() {
	const f = storeFixture(),
		original = database.query.getMockImplementation()!;
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let claimReached = false;
	try {
		database.query.mockImplementation((config: unknown, values?: unknown[]) => {
			const text =
				typeof config === "string" ? config : (config as { text: string }).text;
			if (!text.includes("SET lease_owner=$4")) {
				return original(config as never, values as never);
			}
			claimReached = true;
			const ms =
				typeof config === "object"
					? (config as { query_timeout?: number }).query_timeout
					: undefined;
			return new Promise((_resolve, reject) => {
				if (typeof ms === "number" && Number.isFinite(ms)) {
					setTimeout(() => reject(Error("SYNTHETIC_QUERY_TIMEOUT")), ms);
				}
			});
		});
		let settled = false;
		void performRecipeMaintenance(
			f.api as never,
			f.scope,
			f.pins,
			"artifact-upload",
		).then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await vi.advanceTimersByTimeAsync(20001);
		expect(claimReached, "claim actually reached").toBe(true);
		expect(settled, "claim settles by service20s").toBe(true);
		expect(f.api.get).not.toHaveBeenCalled();
		expect(f.api.writeFile).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
async function serviceFinalizationIsBounded() {
	const f = storeFixture(),
		original = database.query.getMockImplementation()!;
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let finalReached = false;
	try {
		database.query.mockImplementation((config: unknown, values?: unknown[]) => {
			const text =
				typeof config === "string" ? config : (config as { text: string }).text;
			if (!text.includes("lease_owner=NULL")) {
				return original(config as never, values as never);
			}
			finalReached = true;
			const ms =
				typeof config === "object"
					? (config as { query_timeout?: number }).query_timeout
					: undefined;
			return new Promise((_resolve, reject) => {
				if (typeof ms === "number" && Number.isFinite(ms)) {
					setTimeout(() => reject(Error("SYNTHETIC_QUERY_TIMEOUT")), ms);
				}
			});
		});
		let settled = false;
		void performRecipeMaintenance(
			f.api as never,
			f.scope,
			f.pins,
			"artifact-upload",
		).then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await vi.advanceTimersByTimeAsync(20001);
		expect(finalReached, "final query actually reached").toBe(true);
		expect(settled, "final query settles by service20s").toBe(true);
		expect(f.api.writeFile).toHaveBeenCalledTimes(4);
		noForbidden(f);
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
test(
	"actual service initial SQL read is bounded before any SDK factory/provider work",
	serviceInitialReadIsBounded,
);
test(
	"actual service hanging acquisition cannot exceed total20s or invoke provider after deadline",
	serviceLateClaimIsBounded,
);
test(
	"actual service hanging final SQL acknowledgement is bounded without replaying four writes",
	serviceFinalizationIsBounded,
);
async function lateSuccessfulClaimCannotConstructSdk() {
	const f = storeFixture(),
		original = database.query.getMockImplementation()!,
		factory = vi.fn(() => f.api);
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let claimReached = false;
	try {
		database.query.mockImplementation((config: unknown, values?: unknown[]) => {
			const text =
				typeof config === "string" ? config : (config as { text: string }).text;
			if (!text.includes("SET lease_owner=$4")) {
				return original(config as never, values as never);
			}
			claimReached = true;
			return new Promise((resolve) =>
				setTimeout(
					() => resolve(original(config as never, values as never)),
					30000,
				),
			);
		});
		void performRecipeMaintenance(
			factory as never,
			f.scope,
			f.pins,
			"artifact-upload",
		).catch(() => {});
		await vi.advanceTimersByTimeAsync(30001);
		expect(claimReached).toBe(true);
		expect(
			factory,
			"late successful claim cannot construct SDK after service budget",
		).not.toHaveBeenCalled();
		expect(f.api.get).not.toHaveBeenCalled();
		expect(f.api.writeFile).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
test(
	"a successful but late SQL claim cannot reset total budget or construct SDK/provider after deadline",
	lateSuccessfulClaimCannotConstructSdk,
);
async function serviceBudgetCannotResetBetweenReadAndClaim() {
	const f = storeFixture(),
		original = database.query.getMockImplementation()!,
		factory = vi.fn(() => f.api);
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	let readReached = false,
		claimReached = false;
	try {
		database.query.mockImplementation((config: unknown, values?: unknown[]) => {
			const text =
					typeof config === "string"
						? config
						: (config as { text: string }).text,
				delay =
					text.startsWith("SELECT") && !readReached
						? ((readReached = true), 12000)
						: text.includes("SET lease_owner=$4")
							? ((claimReached = true), 12000)
							: 0;
			if (!delay) {
				return original(config as never, values as never);
			}
			const timeout =
				typeof config === "object"
					? (config as { query_timeout?: number }).query_timeout
					: undefined;
			return new Promise((resolve, reject) => {
				if (typeof timeout === "number" && timeout < delay) {
					setTimeout(() => reject(Error("SYNTHETIC_QUERY_TIMEOUT")), timeout);
				} else {
					setTimeout(
						() => resolve(original(config as never, values as never)),
						delay,
					);
				}
			});
		});
		let settled = false;
		void performRecipeMaintenance(
			factory as never,
			f.scope,
			f.pins,
			"artifact-upload",
		).then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await vi.advanceTimersByTimeAsync(24001);
		expect(readReached && claimReached).toBe(true);
		expect(settled, "one service budget across sequential SQL awaits").toBe(
			true,
		);
		expect(
			factory,
			"12s read plus12s claim cannot reset total20s",
		).not.toHaveBeenCalled();
		expect(f.api.get).not.toHaveBeenCalled();
		expect(f.api.writeFile).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
test(
	"sequential12s read plus12s claim share one20s total service budget, not20s each",
	serviceBudgetCannotResetBetweenReadAndClaim,
);
async function unknownReadyCannotBeReplayedOrObservedComplete() {
	const f = fixture();
	expect((await f.run("artifact-upload")).error).toBeNull();
	f.api.writeFile.mockClear();
	f.api.writeFile.mockImplementation(async (input: unknown) => {
		expect(JSON.stringify(input)).toContain("/.ready");
		throw Error(PRIVATE);
	});
	await f.run("setup-start");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	expect(f.intent()?.action).toBe("setup-start");
	expect(f.intent()?.status).toBe("unknown");
	f.context.leaseUntil += 60000;
	await f.run("setup-start");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	f.api.get.mockResolvedValue({
		sandbox: {
			id: "bx_independent_existing",
			state: "running",
			setupStatus: "done",
			setupExitCode: 0,
			holdsCreatorLogins: false,
			setupOutput: PRIVATE,
		},
	} as never);
	const observation = await f.run("setup-observe");
	expect(observation.result?.status).toBe("unknown");
	expect(f.intent()?.status).toBe("unknown");
	expect(f.api.writeFile).toHaveBeenCalledTimes(1);
	noForbidden(f);
}
test(
	"ambiguous .ready acknowledgement never repeats gate release or becomes complete from guest done",
	unknownReadyCannotBeReplayedOrObservedComplete,
);
async function initialReadCannotOutliveOriginalExpiry() {
	const f = storeFixture(),
		expiry = Date.now() + 1000;
	f.row.state.acceptedAt = expiry - 600000;
	f.row.expiresAt = new Date(expiry);
	f.row.exactExpiresAt = new Date(expiry).toISOString().slice(0, -1) + "000Z";
	f.pins.expectedExpiresAt = f.row.exactExpiresAt;
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	try {
		const reached = vi.fn((config: unknown) => {
			const timeout =
				typeof config === "object"
					? (config as { query_timeout?: number }).query_timeout
					: undefined;
			return new Promise((_resolve, reject) => {
				if (typeof timeout === "number") {
					setTimeout(() => reject(Error("SYNTHETIC_QUERY_TIMEOUT")), timeout);
				}
			});
		});
		database.query.mockImplementation(reached);
		let settled = false;
		void performRecipeMaintenance(
			f.api as never,
			f.scope,
			f.pins,
			"artifact-upload",
		).then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await vi.advanceTimersByTimeAsync(1001);
		expect(reached).toHaveBeenCalled();
		expect(settled, "original expiry1000ms beats generic20000ms").toBe(true);
		expect(f.api.get).not.toHaveBeenCalled();
		expect(f.api.writeFile).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	}
}
test(
	"initial service read respects original1000ms expiry instead of only generic20s cap",
	initialReadCannotOutliveOriginalExpiry,
);
function acknowledgedWrite(input: unknown) {
	const { fileWriteRequest: request } = input as {
		fileWriteRequest: {
			path: string;
			content: string;
			encoding: "base64" | "utf8";
		};
	};
	return {
		ok: true,
		success: true,
		type: "file.written" as const,
		path: request.path,
		encoding: request.encoding,
		size: Buffer.byteLength(request.content, request.encoding),
	};
}
