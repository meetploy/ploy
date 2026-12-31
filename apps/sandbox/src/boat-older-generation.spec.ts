import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { db, eq, SandboxStatus, tables } from "@meetploy/db";
import { createSandboxRoutes } from "@meetploy/sandbox-core";
import { createSandboxToken } from "@meetploy/shared";

import { planBoatSetupRecipe, sha256 } from "./boat-recipe.js";

import type { AddressInfo } from "node:net";

/**
 * Machines from before the project's present image or lifetime: a worker's signed
 * calls through the real routes, manager, project policy, PostgreSQL store and
 * Boat client, up to what a provider on the network receives. New images are
 * activated through the real recipe route.
 */

const SERVICE_TOKEN = "a-long-static-shared-secret-for-api";

interface Machine {
	type: string;
	state: string;
	hasDisk: boolean;
	from: unknown;
}
const machines = new Map<string, Machine>();
/** Named snapshots Boat still has, by template name. */
const templates = new Map<
	string,
	{ status: string; snapshotId: string; sourceSandboxId: string }
>();
const requests: { method: string; path: string; body: unknown }[] = [];
/** Runs before the next resume is answered. */
let beforeResume: ((machine: Machine) => void) | undefined;

const boat = createServer((request, response) => {
	const chunks: Buffer[] = [];
	request.on("data", (chunk: Buffer) => chunks.push(chunk));
	request.on("end", () => {
		const text = Buffer.concat(chunks).toString("utf8");
		const path = new URL(request.url!, "http://boat").pathname;
		const method = request.method!;
		const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
		requests.push({ method, path, body });
		const answer = (status: number, value: object = {}) => {
			response.writeHead(status, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ ok: status === 200, ...value }));
		};
		const notFound = () => answer(404, { code: "not_found" });
		const [, name] = /\/named-snapshots\/([^/]+)$/.exec(path) ?? [];
		if (name) {
			const snapshot = templates.get(decodeURIComponent(name));
			return snapshot
				? answer(200, { type: "snapshot.info", snapshot })
				: notFound();
		}
		if (method === "POST" && path === "/sandboxes") {
			const id = `bx_${randomUUID().replaceAll("-", "")}`;
			const type = typeof body.type === "string" ? body.type : "default";
			machines.set(id, {
				type,
				state: "ready",
				hasDisk: true,
				from: body.from,
			});
			return answer(200, { sandbox: { id, state: "ready", type } });
		}
		const [, erased] = /^\/deletion-operations\/(.+)$/.exec(path) ?? [];
		const erase = (targetId: string) => ({
			type: "deletion",
			operation: { id: targetId, targetId, status: "completed" },
		});
		if (erased) {
			return answer(200, erase(erased));
		}
		const [, id, action] = /^\/sandboxes\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [];
		const machine = machines.get(id ?? "");
		if (!machine) {
			return notFound();
		}
		if (method === "DELETE") {
			machines.delete(id);
			return answer(200, erase(id));
		}
		if (action === "resume") {
			beforeResume?.(machine);
			beforeResume = undefined;
			if (!machine.hasDisk) {
				return notFound();
			}
			machine.state = "ready";
			machine.type = typeof body.type === "string" ? body.type : machine.type;
		}
		if (action === "stop") {
			machine.state = "archived";
		}
		if (action === "commands") {
			return answer(200, {
				type: "command.finished",
				success: true,
				exitCode: 0,
				timedOut: false,
				stdout: machine.from,
				stderr: "",
			});
		}
		if (method === "PUT") {
			return answer(200, {
				success: true,
				type: "file.written",
				path: body.path,
				encoding: body.encoding,
				size: Buffer.byteLength(String(body.content)),
			});
		}
		answer(200, {
			type: "sandbox.info",
			sandbox: {
				id,
				state: machine.state,
				type: machine.type,
				snapshotAvailable: machine.hasDisk,
			},
		});
	});
});
await new Promise<void>((resolve) => boat.listen(0, "127.0.0.1", resolve));
for (const [name, value] of Object.entries({
	NODE_ENV: "production",
	PLOY_AI_TOKEN_SECRET: "a-test-secret-that-is-at-least-32-chars",
	SANDBOX_AUTH_TOKEN: SERVICE_TOKEN,
	SANDBOX_PROVIDER: "boat",
	BOAT_API_KEY: "synthetic-fixture-key",
	BOAT_BASE_URL: `http://127.0.0.1:${String((boat.address() as AddressInfo).port)}`,
	BOAT_ORG: "",
	BOAT_TTL_SECONDS: "",
	BOAT_MACHINE_TYPE: "",
	BOAT_TEMPLATE: "",
	BOAT_TEMPLATE_SNAPSHOT_ID: "",
	SANDBOX_AI_URL: "",
	SANDBOX_PROJECT_POLICIES: "",
})) {
	vi.stubEnv(name, value);
}
// The service picks its provider when it is loaded.
const { manager } = await import("./manager.js");
const { createBoatRecipeRoutes } = await import("./boat-recipe-routes.js");

const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
const organizationId = `older-org-${suffix}`;
const otherOrganizationId = `older-other-org-${suffix}`;
const policies = tables.sandboxProjectPolicy;
const recipes = createBoatRecipeRoutes();
const logError = vi.fn();
const routes = createSandboxRoutes(manager, {
	authorizeScope: async () => true,
	logger: { info: () => {}, warn: () => {}, error: logError },
});

let projectId: string;
let otherProjectId: string;

async function createProject(id: string) {
	await db.insert(tables.project).values({
		id,
		name: "Older",
		organizationId,
		deploymentUrl: `https://${id}.test`,
	});
}
beforeAll(async () => {
	await db.insert(tables.organization).values([
		{ id: organizationId, name: "Older" },
		{ id: otherOrganizationId, name: "Other" },
	]);
});
beforeEach(async () => {
	const id = randomUUID().replaceAll("-", "").slice(0, 8);
	projectId = `older-project-${id}`;
	otherProjectId = `older-other-project-${id}`;
	await createProject(projectId);
	await createProject(otherProjectId);
	beforeResume = undefined;
});
afterAll(async () => {
	for (const id of [organizationId, otherOrganizationId]) {
		await db
			.delete(tables.sandboxRecipeOperation)
			.where(eq(tables.sandboxRecipeOperation.organizationId, id));
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
	vi.unstubAllEnvs();
	boat.closeAllConnections();
	await new Promise<void>((resolve) => boat.close(() => resolve()));
});

/** A finished recipe operation of the project, and its template at Boat. */
async function prepareImage(owner = projectId) {
	const operationId = `operation-${randomUUID().slice(0, 8)}`;
	const recipe = {
		organizationId,
		projectId: owner,
		sourceKind: "boat-setup" as const,
		operationId,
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
		snapshotId: `snapshot-${operationId}`,
	};
	await db.insert(tables.sandboxRecipeOperation).values({
		id: operationId,
		organizationId,
		projectId: owner,
		idempotencyKey: operationId,
		recipeHash: state.recipeHash,
		sourceDigest: recipe.sourceDigest,
		recipe: recipe as unknown as Record<string, unknown>,
		state: state as unknown as Record<string, unknown>,
		phase: "ready",
		expiresAt: new Date(state.acceptedAt + 600_000),
	});
	templates.set(state.templateName, {
		status: "ready",
		snapshotId: state.snapshotId,
		sourceSandboxId: state.sandboxId,
	});
	return {
		operationId,
		template: state.templateName,
		image: `boat-template:${state.snapshotId}`,
	};
}

/** Prepares an image and makes it the project's own, as an owner does. */
async function activateImage() {
	const image = await prepareImage();
	const response = await recipes.request(`/${image.operationId}/activate`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${SERVICE_TOKEN}`,
		},
		body: JSON.stringify({
			organizationId,
			projectId,
			confirmation: projectId,
		}),
	});
	expect(response.status).toBe(200);
	return image;
}

async function policy() {
	const row = await db.query.sandboxProjectPolicy.findFirst({
		where: { projectId },
	});
	return row!;
}

/** What `PUT /projects/{projectId}/sandbox-policy/execution-limits` stores. */
async function approveLifetime(ttlSeconds: number) {
	const { provenance, revision } = await policy();
	await db
		.update(policies)
		.set({
			provenance: {
				...provenance,
				executionLimits: { machineType: "small", ttlSeconds },
			},
			revision: revision + 1,
		})
		.where(eq(policies.projectId, projectId));
}

async function call(
	action: string,
	launch?: Record<string, unknown>,
	body: Record<string, unknown> = {},
	externalId = "task",
) {
	return await routes.request(`/${externalId}/${action}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${await createSandboxToken(organizationId, projectId)}`,
		},
		body: JSON.stringify({
			scope: { bindingName: "SANDBOX" },
			...body,
			launch,
		}),
	});
}

/** The next command of the app; answers with the template of its machine. */
async function command(launch?: Record<string, unknown>) {
	const response = await call("exec", launch, { command: "true" });
	return {
		status: response.status,
		template: response.ok
			? ((await response.json()) as { stdout: string }).stdout
			: undefined,
	};
}

async function record(externalId = "task") {
	const row = await db.query.sandbox.findFirst({
		where: { projectId, externalId },
	});
	return row!;
}

/** Refused for this reason, which only the log of the service names. */
async function expectFailure(
	call: Promise<{ status: number }>,
	reason: string,
) {
	logError.mockClear();
	expect((await call).status).toBe(500);
	expect(JSON.stringify(logError.mock.calls)).toContain(reason);
}

const machineOf = async () => machines.get((await record()).containerId!)!;

/** Boat stopped the machine when its lifetime ended, as for a paused task. */
async function pause() {
	(await machineOf()).state = "archived";
	await db
		.update(tables.sandbox)
		.set({ status: SandboxStatus.SLEEPING })
		.where(eq(tables.sandbox.id, (await record()).id));
	requests.length = 0;
}

const sent = (path: RegExp) =>
	requests
		.filter((request) => request.method === "POST" && path.test(request.path))
		.map(({ body }) => body as Record<string, unknown>);
const creates = () => sent(/^\/sandboxes$/);
const resumes = () => sent(/\/resume$/);
const readsTemplate = () =>
	requests.some(({ path }) => path.includes("/named-snapshots/"));

/** A project with an image and one sandbox made from it. */
async function machine(launch?: Record<string, unknown>) {
	const image = await activateImage();
	expect((await call("launch", launch)).status).toBe(200);
	const row = await record();
	expect(row).toMatchObject({
		status: "running",
		image: image.image,
		launchPolicyKey: `db:${projectId}:1:boat:small:600`,
	});
	requests.length = 0;
	return { ...image, row };
}

/** What the project's owner can change while a machine exists. */
const CHANGES: [string, () => Promise<unknown>][] = [
	["a new image", activateImage],
	["a new lifetime", async () => await approveLifetime(3600)],
	[
		"a new image and a new lifetime",
		async () => {
			await activateImage();
			await approveLifetime(3600);
		},
	],
	[
		"two new images",
		async () => {
			await activateImage();
			await activateImage();
		},
	],
];

describe.each(CHANGES)("after %s", (_name, change) => {
	test("the next command to a running machine still works", async () => {
		const { template, row } = await machine();
		await change();
		requests.length = 0;
		for (const launch of [undefined, { ttlSeconds: 300 }]) {
			expect(await command(launch)).toEqual({ status: 200, template });
		}
		expect(creates()).toEqual([]);
		expect(resumes()).toEqual([]);
		expect(await record()).toMatchObject({
			containerId: row.containerId,
			image: row.image,
			launchPolicyKey: row.launchPolicyKey,
			status: "running",
		});
	});

	test("a paused machine goes on, again and again, as what it was", async () => {
		const { template, row } = await machine();
		await change();
		for (let start = 0; start < 3; start++) {
			await pause();
			expect(await command({ ttlSeconds: 500 })).toEqual({
				status: 200,
				template,
			});
			expect(resumes()).toMatchObject([{ ttlSeconds: 500 }]);
			expect(creates()).toEqual([]);
			expect(readsTemplate()).toBe(false);
			expect(await record()).toMatchObject({
				containerId: row.containerId,
				image: row.image,
				launchPolicyKey: row.launchPolicyKey,
				creationAttempt: row.creationAttempt,
				status: "running",
			});
		}
	});
});

test("it goes on after its old template was deleted at Boat", async () => {
	const { template } = await machine();
	await activateImage();
	templates.delete(template);
	await pause();
	expect(await command()).toEqual({ status: 200, template });
	expect(resumes()).toHaveLength(1);
});

test("a new sandbox gets the new image", async () => {
	await machine();
	const { template, image } = await activateImage();
	await approveLifetime(3600);
	requests.length = 0;
	expect((await call("launch", undefined, {}, "new-task")).status).toBe(200);
	expect(creates()).toMatchObject([{ from: template, type: "small" }]);
	expect(await record("new-task")).toMatchObject({
		image,
		launchPolicyKey: `db:${projectId}:3:boat:small:3600`,
	});
});

test("a destroyed one is made anew from the new image", async () => {
	const { row } = await machine();
	const { template } = await activateImage();
	await db
		.update(tables.sandbox)
		.set({
			status: SandboxStatus.DESTROYED,
			containerId: null,
			creationAttempt: null,
		})
		.where(eq(tables.sandbox.id, row.id));
	expect(await command()).toEqual({ status: 200, template });
});

describe("the size of the machine", () => {
	test.each(["small", "default", "large"])(
		"%s stays, whether the call names it or no size",
		async (machineType) => {
			const { template } = await machine({ machineType });
			await activateImage();
			for (const launch of [undefined, { machineType }]) {
				await pause();
				expect(await command(launch)).toEqual({ status: 200, template });
				expect(resumes()).toHaveLength(1);
				expect(resumes()[0]).not.toHaveProperty("type");
				expect((await machineOf()).type).toBe(machineType);
			}
		},
	);

	test("another size is refused, and nothing changes", async () => {
		await machine({ machineType: "large" });
		await activateImage();
		await pause();
		const before = await record();
		await expectFailure(
			command({ machineType: "small" }),
			"only in its own size large",
		);
		expect(resumes()).toEqual([]);
		expect(creates()).toEqual([]);
		expect(await record()).toEqual(before);
	});
});

describe("the lifetime is limited by the present policy", () => {
	test.each([
		["raised", 3600, 3600, 3601],
		["lowered", 300, 300, 301],
	])("%s", async (_name, approved, allowed, refused) => {
		await machine();
		await approveLifetime(approved);
		await pause();
		await expectFailure(
			command({ ttlSeconds: refused }),
			"execution limits exceed",
		);
		expect(resumes()).toEqual([]);
		expect((await command({ ttlSeconds: allowed })).status).toBe(200);
		expect(resumes()).toMatchObject([{ ttlSeconds: allowed }]);
		await pause();
		expect((await command()).status).toBe(200);
		expect(resumes()).toMatchObject([{ ttlSeconds: Math.min(600, approved) }]);
	});
});

test("the app stops its older machine, and it goes on afterwards", async () => {
	const { template, row } = await machine();
	await activateImage();
	const inspect = async () =>
		(await (await call("inspect", undefined, { run: true })).json()) as {
			state: string;
			run: string;
		};
	const { run } = await inspect();
	const stopped = await call("stop-run", undefined, { run });
	expect(await stopped.json()).toEqual({ outcome: "accepted" });
	expect(await inspect()).toMatchObject({ state: "stopped" });
	requests.length = 0;
	expect(await command({ ttlSeconds: 400, sleepAfterS: 90 })).toEqual({
		status: 200,
		template,
	});
	expect(resumes()).toMatchObject([{ ttlSeconds: 400 }]);
	expect(await record()).toMatchObject({
		containerId: row.containerId,
		sleepAfterS: 90,
	});
});

describe("without a disk at Boat there is no new, empty machine", () => {
	const NO_DISK = "Boat has no disk left";
	test.each<[string, string, (machine: Machine, id: string) => void]>([
		["the machine is gone", NO_DISK, (_, id) => machines.delete(id)],
		["it was cancelled", NO_DISK, (gone) => (gone.state = "cancelled")],
		["its snapshot expired", NO_DISK, (gone) => (gone.hasDisk = false)],
	])("%s", async (_name, reason, lose) => {
		const { row } = await machine();
		await activateImage();
		await pause();
		lose(await machineOf(), row.containerId!);
		const before = await record();
		for (const action of ["launch", "resume", "exec"]) {
			await expectFailure(call(action, undefined, { command: "true" }), reason);
		}
		expect(creates()).toEqual([]);
		expect(await record()).toEqual(before);
	});

	test("its snapshot expires between the check and the resume", async () => {
		await machine();
		await activateImage();
		await pause();
		beforeResume = (gone) => (gone.hasDisk = false);
		const before = await record();
		await expectFailure(command(), "boat resume failed: HTTP 404");
		expect(resumes()).toHaveLength(1);
		await expectFailure(command(), NO_DISK);
		expect(resumes()).toHaveLength(1);
		expect(creates()).toEqual([]);
		expect(await record()).toEqual(before);
	});
});

describe("operator guards", () => {
	const headers = {
		"content-type": "application/json",
		authorization: `Bearer ${SERVICE_TOKEN}`,
	};
	async function operate(
		action: string,
		body: Record<string, unknown> = {},
		externalId = "task",
	) {
		const response = await routes.request(`/${externalId}/${action}`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				scope: {
					organizationId,
					projectId,
					externalId,
					bindingName: "SANDBOX",
				},
				...body,
			}),
		});
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	}
	const COMMANDS: [string, Record<string, unknown>][] = [
		["guarded/exec", { command: "true" }],
		["guarded/files/write", { path: "/home/user/a", content: "a" }],
		["guarded/processes/start", { command: "true" }],
		["guarded/processes/kill", { processId: "p" }],
	];

	describe.each(COMMANDS)("%s", (action, body) => {
		const expectNothingStarted = async (externalId?: string) => {
			requests.length = 0;
			expect(await operate(action, body, externalId)).toMatchObject({
				status: 409,
				body: { code: "not_running" },
			});
			expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
		};

		test("does not wake a stopped sandbox", async () => {
			await machine();
			await pause();
			const before = await record();
			await expectNothingStarted();
			expect(await record()).toEqual(before);
		});

		test("does not wake a machine whose lifetime ended unnoticed", async () => {
			await machine();
			(await machineOf()).state = "archived";
			await expectNothingStarted();
		});

		test("does not replace a machine that is gone or destroyed", async () => {
			await machine();
			machines.delete((await record()).containerId!);
			await expectNothingStarted();
			expect((await operate("destroy")).status).toBe(200);
			await expectNothingStarted();
		});

		test("does not create an unknown sandbox", async () => {
			await activateImage();
			await expectNothingStarted("unknown");
			expect(await record("unknown")).toBeUndefined();
		});
	});

	test("a guarded command reaches a running sandbox", async () => {
		const { template } = await machine();
		expect(await operate("guarded/exec", { command: "true" })).toMatchObject({
			status: 200,
			body: { stdout: template },
		});
		expect([...creates(), ...resumes()]).toEqual([]);
	});

	test("resume-only goes on with the same machine in its own size", async () => {
		const { row } = await machine({ machineType: "large" });
		await pause();
		expect((await operate("guarded/resume")).status).toBe(200);
		expect(creates()).toEqual([]);
		expect(resumes()).toHaveLength(1);
		expect(resumes()[0]).not.toHaveProperty("type");
		expect(await record()).toMatchObject({
			containerId: row.containerId,
			status: "running",
		});
	});

	test("resume-only never creates a machine", async () => {
		await activateImage();
		requests.length = 0;
		expect(await operate("guarded/resume", {}, "unknown")).toMatchObject({
			status: 409,
			body: { code: "not_resumable" },
		});
		expect(await record("unknown")).toBeUndefined();
		expect((await call("launch")).status).toBe(200);
		await pause();
		const before = await record();
		(await machineOf()).hasDisk = false;
		expect((await operate("guarded/resume")).status).toBe(500);
		expect(await record()).toEqual(before);
		await operate("destroy");
		expect(await operate("guarded/resume")).toMatchObject({ status: 409 });
		expect(creates()).toEqual([]);
	});

	test("a destroy is receipted only on request, and only once", async () => {
		await machine();
		expect(await operate("guarded/destroy")).toEqual({
			status: 200,
			body: { ok: true, deletion: "accepted", erased: true },
		});
		// The first receipt is the only one: this call erased nothing.
		expect(await operate("guarded/destroy")).toEqual({
			status: 200,
			body: { ok: true, deletion: "none" },
		});
		expect((await call("launch")).status).toBe(200);
		expect(await operate("destroy")).toEqual({
			status: 200,
			body: { ok: true, deletion: "accepted" },
		});
	});

	async function activate(
		{ operationId }: { operationId: string },
		expectedRevision?: unknown,
		action = "activate-expected",
	) {
		const response = await recipes.request(`/${operationId}/${action}`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				organizationId,
				projectId,
				confirmation: projectId,
				expectedRevision,
			}),
		});
		return response.status;
	}

	test("activates only at the expected revision, forward and back", async () => {
		const first = await activateImage();
		const second = await prepareImage();
		expect(await activate(second, 1)).toBe(200);
		expect(await policy()).toMatchObject({
			revision: 2,
			templateName: second.template,
		});
		expect(await activate(first, 1)).toBe(409);
		expect(await policy()).toMatchObject({
			revision: 2,
			templateName: second.template,
		});
		expect(await activate(first, 2)).toBe(200);
		expect(await policy()).toMatchObject({
			revision: 3,
			templateName: first.template,
		});
	});

	test("a stale revision is refused even if the recipe is active already", async () => {
		const image = await activateImage();
		await approveLifetime(3600);
		const before = await policy();
		expect(await activate(image, 1)).toBe(409);
		expect(await activate(image, 2)).toBe(200);
		expect(await policy()).toEqual(before);
	});

	test("a project without a policy has no expected revision", async () => {
		expect(await activate(await prepareImage(), 1)).toBe(409);
		expect(await policy()).toBeUndefined();
	});

	test("of two writers with the same revision one wins", async () => {
		await activateImage();
		const images = [await prepareImage(), await prepareImage()];
		const statuses = await Promise.all(
			images.map(async (image) => await activate(image, 1)),
		);
		expect([...statuses].sort()).toEqual([200, 409]);
		expect(await policy()).toMatchObject({
			revision: 2,
			templateName: images[statuses.indexOf(200)].template,
		});
	});

	test("the condition and its path belong together", async () => {
		await activateImage();
		const image = await prepareImage();
		for (const revision of [undefined, 0, 1.5, "1", null]) {
			expect(await activate(image, revision)).toBe(400);
		}
		expect(await activate(image, 1, "activate")).toBe(400);
		expect((await policy()).revision).toBe(1);
		expect(await activate(image, undefined, "activate")).toBe(200);
		expect((await policy()).revision).toBe(2);
	});
});

describe("refused as before", () => {
	/** Neither a running nor a paused one goes on; Boat hears of no start. */
	async function expectRefused(reason = "generation is incompatible") {
		const before = await record();
		await expectFailure(command(), reason);
		await pause();
		await expectFailure(command(), reason);
		expect(creates()).toEqual([]);
		expect(resumes()).toEqual([]);
		const { image, launchPolicyKey, containerId } = await record();
		expect({ image, launchPolicyKey, containerId }).toEqual({
			image: before.image,
			launchPolicyKey: before.launchPolicyKey,
			containerId: before.containerId,
		});
	}
	type Row = Awaited<ReturnType<typeof record>>;
	async function change(values: Partial<Row>) {
		await db
			.update(tables.sandbox)
			.set(values)
			.where(eq(tables.sandbox.id, (await record()).id));
	}

	test("a disabled policy", async () => {
		await machine();
		await activateImage();
		await db
			.update(policies)
			.set({ disabledAt: new Date(), revision: 3 })
			.where(eq(policies.projectId, projectId));
		await expectRefused("policy is disabled");
	});

	test("a policy that is a Docker image now", async () => {
		await machine();
		await db
			.update(policies)
			.set({
				provider: "docker",
				sourceKind: "docker-image",
				image: `registry.test/image@sha256:${"a".repeat(64)}`,
				templateName: null,
				templateSnapshotId: null,
				provenance: null,
				revision: 2,
			})
			.where(eq(policies.projectId, projectId));
		await expectRefused("cannot run on this sandbox provider");
	});

	test.each<[string, () => string | null]>([
		["no key", () => null],
		["a Docker key", () => `db:${projectId}:1`],
		["an operator key", () => "env:image:isolated"],
		["another project", () => `db:${otherProjectId}:1:boat:small:600`],
		["the present revision", () => `db:${projectId}:3:boat:small:300`],
		["a later revision", () => `db:${projectId}:4:boat:small:600`],
		["revision 0", () => `db:${projectId}:0:boat:small:600`],
		["another way to write it", () => `db:${projectId}:01:boat:small:600`],
		["another size", () => `db:${projectId}:1:boat:large:600`],
		["a lifetime never approved", () => `db:${projectId}:1:boat:small:86400`],
		["something before it", () => `x:db:${projectId}:1:boat:small:600`],
		["something after it", () => `db:${projectId}:1:boat:small:600:x`],
	])("a key with %s, even if the receipt agrees", async (_name, key) => {
		const { row } = await machine();
		await activateImage();
		await activateImage();
		const policyKey = key();
		await change({
			launchPolicyKey: policyKey,
			creationAttempt: { ...row.creationAttempt!, policyKey },
		});
		await expectRefused();
	});

	test("an image of another project, even if the receipt agrees", async () => {
		const { row } = await machine();
		await activateImage();
		const { image } = await prepareImage(otherProjectId);
		await change({
			image,
			creationAttempt: {
				...row.creationAttempt!,
				binding: {
					...row.creationAttempt!.binding,
					snapshotId: image.replace("boat-template:", ""),
				},
			},
		});
		await expectRefused();
	});

	test.each<[string, (row: Row) => Partial<Row>]>([
		["no receipt", () => ({ creationAttempt: null })],
		[
			"the receipt of another key",
			({ creationAttempt }) => ({
				creationAttempt: {
					...creationAttempt!,
					policyKey: `db:${projectId}:2:boat:small:600`,
				},
			}),
		],
		[
			"the receipt of another machine",
			({ creationAttempt }) => ({
				creationAttempt: { ...creationAttempt!, allocatedHandle: "bx_other" },
			}),
		],
		[
			"a creation without an answer",
			({ creationAttempt }) => ({
				creationAttempt: { ...creationAttempt!, allocatedHandle: null },
			}),
		],
		[
			"an image of another kind",
			({ image }) => ({ image: image.replace("boat-", "next-") }),
		],
	])("a record with %s", async (_name, values) => {
		const { row } = await machine();
		await activateImage();
		await change(values(row));
		await expectRefused();
	});

	test("another image of the project than the one in its receipt", async () => {
		await machine();
		const { image } = await activateImage();
		await change({ image });
		await expectRefused();
	});

	test("a record of another organization", async () => {
		await machine();
		await activateImage();
		await change({ organizationId: otherOrganizationId });
		await expectRefused();
	});

	test("a machine with a protected lease", async () => {
		await machine();
		await activateImage();
		const scope = {
			organizationId,
			projectId,
			externalId: "task",
			bindingName: "SANDBOX",
		};
		await change({ protectedLease: { leaseId: "lease", scopeHash: "hash" } });
		await expect(manager.ensureRunning(scope, undefined)).rejects.toThrow(
			"generation is incompatible",
		);
	});
});
