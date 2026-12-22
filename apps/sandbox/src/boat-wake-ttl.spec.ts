import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
	createSandboxRoutes,
	remainingLeaseTtlSeconds,
	SandboxManager,
} from "@meetploy/sandbox-core";
import { createSandboxToken } from "@meetploy/shared";

import { resolveNativeProjectLaunch } from "./boat-project-policy.js";
import {
	boatRecipeProvenance,
	planBoatSetupRecipe,
	sha256,
} from "./boat-recipe.js";

import type { tables } from "@meetploy/db";
import type * as DatabaseModule from "@meetploy/db";
import type {
	SandboxRecord,
	SandboxRuntime,
	SandboxStore,
	StoredExecutionLease,
} from "@meetploy/sandbox-core";
import type { SandboxLaunchOptions } from "@meetploy/shared";

vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: { query: {} },
}));

/**
 * Every way a native (Boat recipe) sandbox is launched, resumed or woken, each
 * through the real sandbox routes and SandboxManager down to the provider
 * launch, with the project policy applied as production composes it
 * (`resolveConfiguredProjectLaunch` -> `resolveNativeProjectLaunch`, then the
 * private-profile lease clamp). Rule: a wake that names no TTL never gets the
 * full approved TTL; it gets min(native default 600 s, approved). An explicit
 * TTL above the approved one is refused, one at or below it is honoured.
 */

const SECRET = "a-test-secret-that-is-at-least-32-chars";
const STATIC = "a-long-static-shared-secret-for-api";
const NATIVE_DEFAULT_TTL = 600;
const scope = {
	organizationId: "org-fixture",
	projectId: "project-fixture",
	externalId: "task-fixture",
	bindingName: "Sandbox",
};

function recipeFixture() {
	const recipe = {
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		sourceKind: "boat-setup" as const,
		operationId: "operation-fixture",
		setupScript: "true",
		sourceDigest: sha256("true"),
		runtimeBundleDigest: sha256("runtime"),
		cliVersions: { fixture: "1.0.0" },
		artifacts: [
			{
				name: "runtime.mjs",
				sha256: sha256("runtime"),
				contentBase64: Buffer.from("runtime").toString("base64"),
			},
		],
		boatOrg: "personal",
	};
	const state = {
		...planBoatSetupRecipe(recipe),
		phase: "ready" as const,
		sandboxId: "bx_builder",
		snapshotId: "snapshot-fixture",
	};
	return { recipe, state, provenance: boatRecipeProvenance(recipe, state) };
}

/**
 * The stored native policy, built directly rather than through the policy
 * API. Its approved TTL is read where the launch is derived from it; the
 * stored-policy validity ceiling (still 600 s here, raised to 3600 s by
 * meetploy/ploy#790) is a separate check, so while it stands a 3600 s policy is
 * modelled by an approved value that passes that check and is 3600 s for the
 * launch. Once the ceiling allows 3600 the plain row is used instead.
 */
function policyRow(
	approved: number,
	simulateRaisedCeiling: boolean,
): typeof tables.sandboxProjectPolicy.$inferSelect {
	const { provenance, state } = recipeFixture();
	let reads = 0;
	const executionLimits = simulateRaisedCeiling
		? {
				machineType: "small",
				// The validity check reads ttlSeconds four times, then the launch once.
				get ttlSeconds() {
					reads += 1;
					return reads <= 4 ? NATIVE_DEFAULT_TTL : approved;
				},
			}
		: { machineType: "small", ttlSeconds: approved };
	return {
		projectId: scope.projectId,
		organizationId: scope.organizationId,
		provider: "boat",
		sourceKind: "boat-setup",
		image: null,
		templateName: state.templateName,
		templateSnapshotId: state.snapshotId,
		provenance: { ...provenance, executionLimits } as never,
		capabilityProfile: "isolated",
		revision: 7,
		disabledAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
}

const database = {
	query: {
		sandboxRecipeOperation: {
			findFirst: async () => {
				const { recipe, state } = recipeFixture();
				return { id: recipe.operationId, recipe, state };
			},
		},
	},
} as never;

let ceilingAllows3600 = false;

/** A sleeping native sandbox whose next wake goes through the project policy. */
function harness(approved: number, lease?: { expiresAt: number }) {
	let row: SandboxRecord = {
		id: "record",
		externalId: scope.externalId,
		containerId: "slept",
		status: "sleeping",
		image: "boat-template:snapshot-fixture",
		volumeName: "volume",
		launchPolicyKey: `db:${scope.projectId}:7:boat:small:${approved}`,
		protectedLease: lease
			? (lease as unknown as StoredExecutionLease)
			: undefined,
		lastActiveAt: new Date(),
	};
	let state: "running" | "exited" = "exited";
	const store: SandboxStore = {
		find: async () => row,
		create: async () => row,
		update: async (_id, patch) => {
			row = { ...row, ...patch };
			return row;
		},
		touch: async () => {},
	};
	const launched: (number | undefined)[] = [];
	const runtime: SandboxRuntime = {
		name: "boat",
		enforcesLaunchTtl: true,
		workdir: ".",
		procDir: "/processes",
		secretEnvFile: "/private.env",
		isAvailable: async () => true,
		launch: async (spec) => {
			launched.push(spec.ttlSeconds);
			state = "running";
			return "woken";
		},
		state: async () => state,
		startedAt: async () => null,
		exec: async () => ({ stdout: "1\n", stderr: "", exitCode: 0 }),
		execStream: () => ({
			onStdout: () => {},
			onStderr: () => {},
			onError: () => {},
			onClose: (cb) => queueMicrotask(cb),
			kill: () => {},
		}),
		execDetached: async () => {},
		writeFile: async () => {},
		stop: async () => {},
		destroy: async () => {},
	} as SandboxRuntime;
	const manager = new SandboxManager({
		store,
		runtime,
		prepareLaunch: async () => ({ env: {} }),
		protectedOperations: {
			initialize: async () => {},
			cleanup: async () => {},
			prepareActor: async (_record, command, options) => ({
				command,
				options,
			}),
		},
		// As apps/sandbox/src/manager.ts resolveConfiguredProjectLaunch composes it.
		resolveLaunch: async (s, launch, existing) => {
			const base = await resolveNativeProjectLaunch(
				s,
				launch,
				existing,
				runtime.name,
				policyRow(approved, approved > 600 && !ceilingAllows3600),
				database,
			);
			// private-profile-runtime.ts resolveLease: bounded by the lease.
			return existing?.protectedLease
				? {
						...base,
						ttlSeconds: remainingLeaseTtlSeconds(
							existing.protectedLease.expiresAt,
							Date.now(),
							base.ttlSeconds,
						),
					}
				: base;
		},
	});
	const app = new Hono();
	app.route("/v1/sandboxes", createSandboxRoutes(manager));
	return { manager, app, launched };
}

type Harness = ReturnType<typeof harness>;

async function post(
	h: Harness,
	action: string,
	authorization: string,
	body: Record<string, unknown>,
) {
	const res = await h.app.request(
		`/v1/sandboxes/${scope.externalId}/${action}`,
		{
			method: "POST",
			headers: { "content-type": "application/json", authorization },
			body: JSON.stringify({ scope, ...body }),
		},
	);
	return res.ok;
}
const worker = async () =>
	`Bearer ${await createSandboxToken(scope.organizationId, scope.projectId)}`;
const withTtl = (ttl: number | undefined): SandboxLaunchOptions | undefined =>
	ttl === undefined ? undefined : { ttlSeconds: ttl };

interface WakePath {
	path: string;
	/** Whether the caller can name a TTL at all on this path. */
	callerTtl: boolean;
	/** Ignores a lease when undefined. */
	lease?: boolean;
	wake: (h: Harness, ttl: number | undefined) => Promise<boolean>;
}

const PATHS: WakePath[] = [
	{
		// Phantom's PloySandboxAdapter: SANDBOX.get(id) then exec/startProcess.
		path: "Phantom wake (worker binding exec)",
		callerTtl: true,
		wake: async (h, ttl) =>
			await post(h, "exec", await worker(), {
				command: "true",
				launch: withTtl(ttl),
			}),
	},
	{
		path: "worker wake (binding launch)",
		callerTtl: true,
		wake: async (h, ttl) =>
			await post(h, "launch", await worker(), { launch: withTtl(ttl) }),
	},
	{
		path: "API wake (trusted service launch)",
		callerTtl: true,
		wake: async (h, ttl) =>
			await post(h, "launch", `Bearer ${STATIC}`, { launch: withTtl(ttl) }),
	},
	{
		// apps/api sandboxes.ts launchRoute relays only image/env/idle options.
		path: "dashboard launch (apps/api /launch relay)",
		callerTtl: false,
		wake: async (h) =>
			await post(h, "launch", `Bearer ${STATIC}`, {
				launch: { sleepAfterS: 600, keepAlive: false },
			}),
	},
	{
		// apps/api sandboxes.ts simpleActionRoute("resume") relays only the scope.
		path: "dashboard resume (apps/api /resume relay)",
		callerTtl: false,
		wake: async (h) => await post(h, "resume", `Bearer ${STATIC}`, {}),
	},
	{
		// private-profile-runtime.ts initialize, private-profile-proof.ts advance.
		path: "private profile (ensureRunning, 2 h lease)",
		callerTtl: false,
		lease: true,
		wake: async (h) =>
			await h.manager.ensureRunning(scope, undefined).then(
				() => true,
				() => false,
			),
	},
];

const APPROVED = [600, 3600];
type CallerTtl = "absent" | 300 | "approved" | "approved+1";
const CALLER_TTLS: CallerTtl[] = ["absent", 300, "approved", "approved+1"];

const ROWS = PATHS.flatMap((p) =>
	APPROVED.flatMap((approved) =>
		CALLER_TTLS.filter((c) => p.callerTtl || c === "absent").map((caller) => {
			const ttl =
				caller === "absent"
					? undefined
					: caller === "approved"
						? approved
						: caller === "approved+1"
							? approved + 1
							: caller;
			const expected =
				ttl === undefined
					? Math.min(NATIVE_DEFAULT_TTL, approved)
					: ttl > approved
						? "refused"
						: ttl;
			return [p.path, approved, caller, expected, p, ttl] as const;
		}),
	),
);

beforeEach(async () => {
	process.env.NODE_ENV = "production";
	process.env.PLOY_AI_TOKEN_SECRET = SECRET;
	process.env.SANDBOX_AUTH_TOKEN = STATIC;
	ceilingAllows3600 = await resolveNativeProjectLaunch(
		scope,
		undefined,
		null,
		"boat",
		policyRow(3600, false),
		database,
	).then(
		() => true,
		() => false,
	);
});
afterEach(() => {
	delete process.env.NODE_ENV;
	delete process.env.PLOY_AI_TOKEN_SECRET;
	delete process.env.SANDBOX_AUTH_TOKEN;
});

describe("native sandbox launch/wake/resume TTL on every path", () => {
	test.each(ROWS)(
		"%s | approved %i | caller %s -> %s",
		async (_path, approved, _caller, expected, p, ttl) => {
			const h = harness(
				approved,
				p.lease ? { expiresAt: Date.now() + 2 * 60 * 60 * 1000 } : undefined,
			);
			const ok = await p.wake(h, ttl);
			if (expected === "refused") {
				expect(ok).toBe(false);
				expect(h.launched).toEqual([]);
			} else {
				expect(h.launched).toEqual([expected]);
			}
		},
	);

	test("a 3600 s approved policy reaches the launch (explicit 3600 is honoured)", async () => {
		const h = harness(3600);
		await post(h, "launch", `Bearer ${STATIC}`, {
			launch: { ttlSeconds: 3600 },
		});
		expect(h.launched).toEqual([3600]);
	});
});
