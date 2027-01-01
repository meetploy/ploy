import { createServer } from "node:http";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createSandboxRoutes, SandboxManager } from "@meetploy/sandbox-core";
import { createSandboxToken } from "@meetploy/shared";

import { resolveNativeProjectLaunch } from "./boat-project-policy.js";
import {
	boatRecipeProvenance,
	planBoatSetupRecipe,
	sha256,
} from "./boat-recipe.js";
import { BoatRuntime, createBoatApi } from "./boat-runtime.js";

import type { tables } from "@meetploy/db";
import type * as DatabaseModule from "@meetploy/db";
import type { SandboxRecord, SandboxStore } from "@meetploy/sandbox-core";
import type { Server } from "node:http";

vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: { query: {} },
}));

/**
 * The machine size of a worker's call, from the signed token through the real
 * routes, manager, project policy, BoatRuntime and Boat SDK to what a provider
 * on the network receives.
 */

const SECRET = "a-test-secret-that-is-at-least-32-chars";
const ORGANIZATION = "org-fixture";
const PROJECT = "project-fixture";
const EXTERNAL_ID = "task-fixture";
const SIZES = ["small", "default", "large"] as const;
const POLICY_KEY = `db:${PROJECT}:7:boat:small:600`;

interface BoatRequest {
	method: string;
	path: string;
	body: Record<string, unknown>;
}

/** Boat as far as a launch needs it. Reports the size it was asked for. */
function fakeBoat() {
	const requests: BoatRequest[] = [];
	const boat = {
		requests,
		state: "ready",
		size: "default",
		/** The next create or resume gets this answer instead. */
		refusal: undefined as { status: number; code: string } | undefined,
		sent: (action: "create" | "resume") =>
			requests
				.filter(
					({ method, path }) =>
						method === "POST" &&
						(action === "create"
							? path.endsWith("/sandboxes")
							: path.endsWith("/resume")),
				)
				.map(({ body }) => body),
	};
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			const path = new URL(request.url ?? "/", "http://boat").pathname;
			const method = request.method ?? "";
			const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
			requests.push({ method, path, body });
			const starts =
				method === "POST" &&
				(path.endsWith("/sandboxes") || path.endsWith("/resume"));
			const answer = (status: number, value: unknown) => {
				response.writeHead(status, { "Content-Type": "application/json" });
				response.end(JSON.stringify(value));
			};
			if (starts && boat.refusal) {
				const { status, code } = boat.refusal;
				answer(status, { ok: false, code, error: code, message: code });
				return;
			}
			if (starts) {
				boat.state = "ready";
				boat.size = typeof body.type === "string" ? body.type : boat.size;
			}
			if (path.includes("/named-snapshots/")) {
				answer(200, {
					ok: true,
					type: "snapshot.info",
					snapshot: { status: "ready", snapshotId: "snapshot-fixture" },
				});
				return;
			}
			if (method === "PUT") {
				answer(200, {
					ok: true,
					success: true,
					type: "file.written",
					path: body.path,
					encoding: body.encoding,
					size: Buffer.byteLength(String(body.content)),
				});
				return;
			}
			if (method === "DELETE" || path.includes("deletion")) {
				answer(200, {
					ok: true,
					operation: { id: "delete-fixture", status: "completed" },
				});
				return;
			}
			answer(200, {
				ok: true,
				type: "sandbox.info",
				sandbox: {
					id: "bx_fixture1",
					state: boat.state,
					type: boat.size,
					snapshotAvailable: true,
				},
			});
		});
	});
	return { boat, server };
}

function recipePolicy(): [
	typeof tables.sandboxProjectPolicy.$inferSelect,
	never,
] {
	const recipe = {
		organizationId: ORGANIZATION,
		projectId: PROJECT,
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
	const findFirst = async () => ({ id: recipe.operationId, recipe, state });
	return [
		{
			projectId: PROJECT,
			organizationId: ORGANIZATION,
			provider: "boat",
			sourceKind: "boat-setup",
			image: null,
			templateName: state.templateName,
			templateSnapshotId: state.snapshotId,
			provenance: boatRecipeProvenance(recipe, state),
			capabilityProfile: "isolated",
			revision: 7,
			disabledAt: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
		{ query: { sandboxRecipeOperation: { findFirst } } } as never,
	];
}

let server: Server;
let boat: ReturnType<typeof fakeBoat>["boat"];
let basePath: string;

beforeEach(async () => {
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", SECRET);
	for (const name of [
		"SANDBOX_AUTH_TOKEN",
		"BOAT_MACHINE_TYPE",
		"BOAT_TEMPLATE",
		"BOAT_TEMPLATE_SNAPSHOT_ID",
		"BOAT_ORG",
		"BOAT_TTL_SECONDS",
	]) {
		vi.stubEnv(name, "");
	}
	({ boat, server } = fakeBoat());
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Missing local fixture port");
	}
	basePath = `http://127.0.0.1:${String(address.port)}/api/v1`;
});
afterEach(async () => {
	vi.unstubAllEnvs();
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The sandbox service of one project of an ordinary organization. */
function service({ recipe = false } = {}) {
	const writes: Partial<SandboxRecord>[] = [];
	let row: SandboxRecord | null = null;
	const store: SandboxStore = {
		find: async () => row,
		create: async (_scope, init) => {
			row = {
				...init,
				id: "record",
				externalId: EXTERNAL_ID,
				containerId: null,
				status: "provisioning",
				lastActiveAt: new Date(),
			};
			writes.push(row);
			return row;
		},
		update: async (_id, patch) => {
			writes.push(patch);
			row = { ...row!, ...patch };
			return row;
		},
		touch: async () => {},
	};
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const [policy, database] = recipePolicy();
	const manager = new SandboxManager({
		store,
		runtime: new BoatRuntime({
			api: createBoatApi({ apiKey: "synthetic-fixture-key", basePath }),
			logger,
			readyTimeoutMs: 1000,
		}),
		prepareLaunch: async () => ({ env: {} }),
		...(recipe
			? {
					resolveLaunch: async (scope, launch, existing) =>
						await resolveNativeProjectLaunch(
							scope,
							launch,
							existing,
							"boat",
							policy,
							database,
						),
				}
			: {}),
	});
	const routes = createSandboxRoutes(manager, {
		authorizeScope: async (scope) =>
			scope.projectId === PROJECT && scope.organizationId === ORGANIZATION,
		logger,
	});
	const headers = async () => ({
		"content-type": "application/json",
		authorization: `Bearer ${await createSandboxToken(ORGANIZATION, PROJECT)}`,
	});
	return {
		writes,
		logger,
		row: () => row,
		/** What a worker with this project's signed token sends. */
		call: async (
			action: string,
			launch?: unknown,
			body: Record<string, unknown> = {},
		) =>
			await routes.request(`/${EXTERNAL_ID}/${action}`, {
				method: "POST",
				headers: await headers(),
				body: JSON.stringify({
					scope: { bindingName: "Sandbox" },
					...body,
					launch,
				}),
			}),
		capabilities: async () =>
			await (
				await routes.request("/capabilities", { headers: await headers() })
			).json(),
		/** The provider paused the machine; its files are in a snapshot. */
		pause: () => {
			boat.state = "archived";
			row = { ...row!, status: "sleeping" };
			writes.length = 0;
			boat.requests.length = 0;
		},
		forget: () => {
			writes.length = 0;
			boat.requests.length = 0;
		},
	};
}

describe("a launch that asks for no size", () => {
	test("no recipe and no pick means no machineType in the request to the provider", async () => {
		const s = service();
		expect((await s.call("launch")).status).toBe(200);
		expect(boat.sent("create")).toHaveLength(1);
		expect(boat.sent("create")[0]).not.toHaveProperty("type");
		expect(boat.sent("create")[0]).not.toHaveProperty("machineType");

		s.pause();
		expect((await s.call("resume")).status).toBe(200);
		expect(boat.sent("resume")).toHaveLength(1);
		expect(boat.sent("resume")[0]).not.toHaveProperty("type");
		expect(boat.sent("resume")[0]).not.toHaveProperty("machineType");
		expect(boat.sent("create")).toEqual([]);
	});

	test("a project with a recipe gets small, also when a bigger sandbox is resumed", async () => {
		const s = service({ recipe: true });
		expect((await s.call("launch")).status).toBe(200);
		expect(boat.sent("create")).toMatchObject([{ type: "small" }]);

		s.pause();
		expect((await s.call("resume", { machineType: "large" })).status).toBe(200);
		s.pause();
		expect((await s.call("resume")).status).toBe(200);
		expect(boat.sent("resume")).toMatchObject([{ type: "small" }]);
		expect(s.row()?.launchPolicyKey).toBe(POLICY_KEY);
	});
});

test("the capability is true for every project", async () => {
	for (const recipe of [true, false]) {
		expect(await service({ recipe }).capabilities()).toEqual({
			launchTtlSeconds: true,
			launchMachineType: true,
			guards: ["require-running", "resume-only", "confirm-erasure"],
		});
	}
});

describe.each([
	["with a recipe", true],
	["without a recipe", false],
])("any organization's project %s", (_name, recipe) => {
	test.each(SIZES)(
		"starts and resumes on %s when it asks for it",
		async (machineType) => {
			const s = service({ recipe });
			expect((await s.call("launch", { machineType })).status).toBe(200);
			expect(boat.sent("create")).toMatchObject([{ type: machineType }]);
			expect(s.row()?.launchPolicyKey).toBe(recipe ? POLICY_KEY : null);

			s.pause();
			// Any route wakes it, not only launch and resume.
			const woken = await s.call(
				"files/write",
				{ machineType },
				{ path: "a.txt", content: "x" },
			);
			expect(woken.status).toBe(200);
			expect(boat.sent("resume")).toMatchObject([{ type: machineType }]);
			expect(boat.sent("create")).toEqual([]);
			expect(s.row()?.launchPolicyKey).toBe(recipe ? POLICY_KEY : null);
		},
	);

	test("a running sandbox is used as it is, whatever size a call names", async () => {
		const s = service({ recipe });
		expect((await s.call("launch")).status).toBe(200);
		const before = s.row();
		s.forget();
		for (const machineType of [...SIZES, undefined]) {
			const res = await s.call("launch", { machineType });
			expect(res.status).toBe(200);
		}
		expect(boat.sent("create")).toEqual([]);
		expect(boat.sent("resume")).toEqual([]);
		expect(s.writes).toEqual([]);
		expect(s.row()).toEqual(before);
	});

	test("a size too small for the files fails; no other size is tried", async () => {
		const s = service({ recipe });
		await s.call("launch", { machineType: "large" });
		s.pause();
		boat.refusal = { status: 409, code: "type_too_small" };
		const res = await s.call("resume", { machineType: "default" });
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(boat.sent("resume")).toMatchObject([{ type: "default" }]);
		expect(boat.sent("create")).toEqual([]);
		expect(s.row()?.containerId).toBe("bx_fixture1");
	});
});

describe("the provider's limit on sandboxes that run at once", () => {
	test.each(
		[true, false].flatMap((recipe) =>
			SIZES.map((machineType) => [machineType, recipe] as const),
		),
	)(
		"holds for %s as well (recipe: %s): nothing starts, and no other size is tried",
		async (machineType, recipe) => {
			const s = service({ recipe });
			boat.refusal = { status: 429, code: "limit_reached" };
			expect((await s.call("launch", { machineType })).ok).toBe(false);
			expect(new Set(boat.sent("create").map((body) => body.type))).toEqual(
				new Set([machineType]),
			);
			expect(s.row()?.containerId).toBeNull();
			expect(s.row()?.creationAttempt).toBeNull();

			boat.refusal = undefined;
			await s.call("launch", { machineType });
			s.pause();
			boat.refusal = { status: 429, code: "limit_reached" };
			expect((await s.call("resume", { machineType })).ok).toBe(false);
			expect(new Set(boat.sent("resume").map((body) => body.type))).toEqual(
				new Set([machineType]),
			);
			expect(boat.sent("create")).toEqual([]);
			expect(s.row()?.containerId).toBe("bx_fixture1");
		},
	);
});

describe("a size the provider's account may not use", () => {
	const REFUSALS = [
		"machine_class_plan_required",
		"trial_machine_class_not_allowed",
	];

	test.each(REFUSALS)(
		"%s at create leaves no open attempt: destroy works and nothing else is created",
		async (code) => {
			const s = service({ recipe: true });
			boat.refusal = { status: 403, code };
			const res = await s.call("launch", { machineType: "large" });
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(s.row()?.creationAttempt).toBeNull();
			expect((await s.call("destroy")).status).toBe(200);
			expect(boat.sent("create")).toMatchObject([{ type: "large" }]);
		},
	);

	test.each(REFUSALS)(
		"%s at resume fails and keeps the sandbox",
		async (code) => {
			const s = service({ recipe: true });
			await s.call("launch", { machineType: "large" });
			s.pause();
			boat.refusal = { status: 403, code };
			const res = await s.call("resume", { machineType: "large" });
			expect(res.status).toBeGreaterThanOrEqual(400);
			expect(boat.sent("resume")).toMatchObject([{ type: "large" }]);
			expect(boat.sent("create")).toEqual([]);
			expect(boat.requests.some(({ method }) => method === "DELETE")).toBe(
				false,
			);
			expect(s.row()?.containerId).toBe("bx_fixture1");
		},
	);

	test.each([
		[403, "forbidden"],
		[400, "machine_class_plan_required"],
	])(
		"any other refusal stays an unknown outcome (%i %s)",
		async (status, code) => {
			const s = service({ recipe: true });
			boat.refusal = { status, code };
			await s.call("launch", { machineType: "large" });
			expect(s.row()?.creationAttempt).toMatchObject({ allocatedHandle: null });
		},
	);
});

test("the launch and resume logs carry the size Boat reports", async () => {
	const s = service({ recipe: true });
	const logged = (message: string) =>
		s.logger.info.mock.calls.find(([text]) => text === message)?.[1] as unknown;
	await s.call("launch", { machineType: "large" });
	expect(logged("Boat sandbox launched")).toMatchObject({
		sandboxId: "bx_fixture1",
		machineType: "large",
	});
	s.pause();
	await s.call("resume");
	expect(logged("Boat sandbox resumed")).toEqual({
		sandboxId: "bx_fixture1",
		id: "record",
		machineType: "small",
	});
});
