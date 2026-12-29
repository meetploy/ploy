import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";

import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { createSandboxToken, SANDBOX_RUNTIME_CODE } from "@meetploy/shared";

import { BINDING_BEFORE_DELETION_STATE } from "./testing/binding-before-deletion-state.fixture.js";
import {
	PROVIDER_TEXT,
	startBoatServer,
} from "./testing/boat-server.fixture.js";

import type * as LoggerModule from "@meetploy/logger";
import type { SandboxClient } from "@meetploy/shared";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STATIC_TOKEN = "deletion-refusal-fixture-static-token";
const ALARM = "Sandbox deletions refused for more than a day";

// The job works on every refusal it finds.
const database = await vi.hoisted(async () => {
	const { createThrowawayDatabase } = await import(
		"@meetploy/db/testing/throwaway-database"
	);
	return await createThrowawayDatabase();
});

const logs = vi.hoisted(
	() =>
		[] as { level: string; message: string; data?: Record<string, unknown> }[],
);
vi.mock("@meetploy/logger", async (original) => {
	const log = (level: string) => (message: string, data?: object) => {
		logs.push({ level, message, data: { ...data } });
	};
	return {
		...(await original<typeof LoggerModule>()),
		logger: {
			trace: () => {},
			debug: () => {},
			info: log("info"),
			warn: log("warn"),
			error: log("error"),
		},
	};
});

let boat: Awaited<ReturnType<typeof startBoatServer>>;
const pools = new Set<{ end: () => Promise<void> }>();

/** The service as it runs after a start with this API key; nothing is shared. */
async function startService(key = "limited") {
	vi.resetModules();
	vi.stubEnv("BOAT_API_KEY", key);
	const { manager, runtime } = await import("./manager.js");
	const { BoatRuntime } = await import("./boat-runtime.js");
	const { sweepDeletedProjects, sweepRetention } = await import(
		"./retention.js"
	);
	const { authorizeSandboxScope } = await import("./scope.js");
	const { deletionRefusals, retryRefusedDeletions } = await import(
		"./deletion-refusals.js"
	);
	const { createSandboxRoutes } = await import("@meetploy/sandbox-core");
	const { db, pool, sql, tables } = await import("@meetploy/db");
	const { logger } = await import("@meetploy/logger");
	pools.add(pool);
	if (!(runtime instanceof BoatRuntime)) {
		throw new Error("The fixture needs the Boat runtime");
	}
	const app = new Hono().route(
		"/v1/sandboxes",
		createSandboxRoutes(manager, {
			authorizeScope: authorizeSandboxScope,
			logger,
		}),
	);
	return {
		app,
		db,
		sql,
		tables,
		manager,
		runtime,
		deletionRefusals,
		sweep: async () => await sweepRetention(0),
		sweepDeleted: async () => await sweepDeletedProjects(),
		job: async () => await retryRefusedDeletions(runtime),
	};
}
type Service = Awaited<ReturnType<typeof startService>>;
let service: Service;

interface Project {
	organizationId: string;
	projectId: string;
}
async function createProject(): Promise<Project> {
	const { db, tables } = service;
	const organizationId = `org-${randomUUID()}`;
	const projectId = `project-${randomUUID()}`;
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Fixture" });
	await db.insert(tables.project).values({
		id: projectId,
		name: "Fixture",
		organizationId,
		deploymentUrl: `https://${projectId}.test`,
	});
	return { organizationId, projectId };
}

/** A sandbox that runs on a machine of its own, made by an older key. */
async function createSandbox(
	project: Project,
	values: {
		externalId?: string;
		name?: string;
		row?: Partial<Service["tables"]["sandbox"]["$inferInsert"]>;
	} = {},
) {
	const { db, tables } = service;
	const externalId = values.externalId ?? "task";
	const handle = `bx_${randomUUID().slice(0, 8)}`;
	const [{ id }] = await db
		.insert(tables.sandbox)
		.values({
			...project,
			externalId,
			status: "running" as never,
			containerId: handle,
			volumeName: "volume",
			image: "image",
			lastActiveAt: new Date(Date.now() - HOUR),
			...values.row,
		})
		.returning({ id: tables.sandbox.id });
	addMachine(handle, values.name ?? `ploy-sbx-${id}`);
	return { id, externalId, handle, ...project };
}
function addMachine(id: string, name: string, key = "older") {
	boat.machines.set(id, {
		id,
		name,
		state: "ready",
		createdAt: Date.now() - 2 * HOUR,
		key,
	});
}
const readRow = async (id: string) =>
	await service.db.query.sandbox.findFirst({ where: { id } });

interface Refusal {
	handle: string;
	sandbox_id: string;
	refused_at: Date;
	last_tried_at: Date;
	reported_at: Date | null;
	resolved_at: Date | null;
	resolution: string | null;
}
/** Through SQL, so that the time zone of the driver plays no part. */
async function refusals(): Promise<Refusal[]> {
	const { db, sql } = service;
	const { rows } = await db.execute(
		sql`SELECT handle, sandbox_id, refused_at AT TIME ZONE 'UTC' AS refused_at, last_tried_at AT TIME ZONE 'UTC' AS last_tried_at, reported_at AT TIME ZONE 'UTC' AS reported_at, resolved_at AT TIME ZONE 'UTC' AS resolved_at, resolution FROM sandbox_deletion_refusal ORDER BY refused_at, handle`,
	);
	return rows.map((row) => {
		const date = (value: unknown) => (value ? new Date(String(value)) : null);
		return {
			...(row as unknown as Refusal),
			refused_at: date(row.refused_at)!,
			last_tried_at: date(row.last_tried_at)!,
			reported_at: date(row.reported_at),
			resolved_at: date(row.resolved_at),
		};
	});
}

async function post(
	action: string,
	scope: Project & { externalId: string; bindingName?: string },
	token = STATIC_TOKEN,
	target = service,
) {
	const response = await target.app.request(
		`/v1/sandboxes/${encodeURIComponent(scope.externalId)}/${action}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(token ? { authorization: `Bearer ${token}` } : {}),
			},
			body: JSON.stringify({
				scope: {
					organizationId: scope.organizationId,
					projectId: scope.projectId,
					externalId: scope.externalId,
					bindingName: scope.bindingName ?? "SANDBOX",
				},
			}),
		},
	);
	const text = await response.text();
	answers.push(text);
	return {
		status: response.status,
		body: (response.headers.get("content-type")?.includes("json")
			? JSON.parse(text)
			: text) as Record<string, unknown>,
	};
}
/** Every answer of a test, to look for what must not be in it. */
const answers: string[] = [];

/** The binding a worker gets, of today or of an older deployment. */
async function binding(
	code: string,
	{ organizationId, projectId, externalId }: Project & { externalId: string },
	app: { request: Hono["request"] } = service.app,
) {
	const initialize = runInNewContext(
		`${code.replace("export function initializeSandbox", "function initializeSandbox")}\ninitializeSandbox;`,
		{ Response, AbortSignal },
	) as (...args: unknown[]) => { get: (id: string) => SandboxClient };
	return initialize(
		"SANDBOX",
		{
			fetch: async (url: string, init: RequestInit) =>
				await app.request(url, init),
		},
		"http://sandbox/",
		{ organizationId, projectId },
		await createSandboxToken(organizationId, projectId),
	).get(externalId);
}

const deletes = () =>
	boat.requests
		.filter((request) => request.method === "DELETE")
		.map((request) => request.path.split("/")[2]);
/** Without the line that the database layer writes for any failed query. */
const messages = (level: string) =>
	logs
		.filter((entry) => entry.level === level)
		.map((entry) => entry.message)
		.filter((message) => message !== "Slow or failed database query");
const claimsOfDeletion = () =>
	logs.filter((entry) =>
		/sandbox destroyed|deleted orphaned/i.test(entry.message),
	);
/** Moves the clock; the database and the machines keep the real one. */
const setClock = (time: number) => {
	vi.useFakeTimers({ toFake: ["Date"], now: time });
};

beforeAll(async () => {
	boat = await startBoatServer();
	vi.stubEnv("SANDBOX_PROVIDER", "boat");
	vi.stubEnv("BOAT_BASE_URL", boat.url);
	vi.stubEnv("BOAT_ORG", "");
	vi.stubEnv("BOAT_TEMPLATE", "");
	vi.stubEnv("SANDBOX_AI_URL", "");
	vi.stubEnv("SANDBOX_AUTH_TOKEN", STATIC_TOKEN);
	vi.stubEnv(
		"PLOY_AI_TOKEN_SECRET",
		"deletion-refusal-fixture-secret-longer-than-32-chars",
	);
});
beforeEach(async () => {
	vi.stubEnv("NODE_ENV", "production");
	boat.reset();
	service = await startService();
	const { db, sql } = service;
	await db.execute(sql`DELETE FROM organization`);
	await db.execute(
		sql`DO $$ BEGIN DELETE FROM sandbox_deletion_refusal; EXCEPTION WHEN undefined_table THEN NULL; END $$`,
	);
	logs.length = 0;
	answers.length = 0;
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
afterAll(async () => {
	await Promise.all([...pools].map(async (pool) => await pool.end()));
	await database.drop();
	await boat.close();
	vi.unstubAllEnvs();
});

describe("a deletion that Boat refuses", () => {
	test.each(["api_key_action_forbidden", "api_key_sandbox_forbidden"])(
		"%s: the machine is stopped, the answer says refused, one row, no success in the log",
		async (code) => {
			boat.behaviour.refusal = code;
			const sandbox = await createSandbox(await createProject());
			expect(await post("destroy", sandbox)).toEqual({
				status: 200,
				body: { ok: true, deletion: "refused" },
			});
			expect(boat.machines.get(sandbox.handle)?.state).toBe("archived");
			expect(await readRow(sandbox.id)).toMatchObject({
				status: "destroyed",
				containerId: null,
				destroyedReason: null,
			});
			const [row, ...others] = await refusals();
			expect(others).toEqual([]);
			expect(row).toMatchObject({
				handle: sandbox.handle,
				sandbox_id: sandbox.id,
				reported_at: null,
				resolved_at: null,
				resolution: null,
			});
			expect(row.last_tried_at).toEqual(row.refused_at);
			expect(claimsOfDeletion()).toEqual([]);
			expect(messages("info")).toContain("Sandbox stopped, deletion refused");
			expect(messages("warn")).toHaveLength(1);
			expect(messages("error")).toEqual([]);
		},
	);

	test("a caller of an older deployment sees what it always saw", async () => {
		const project = await createProject();
		const refused = await createSandbox(project);
		const older = await binding(BINDING_BEFORE_DELETION_STATE, refused);
		expect(await older.destroy()).toBeUndefined();
		const gone = {
			state: "destroyed",
			knownStopped: false,
			reservation: "destroyed",
			process: null,
			markerPresent: null,
		};
		expect(await older.inspect()).toEqual(gone);
		expect(await older.inspect({ run: true })).toEqual(gone);
		expect(await older.destroy()).toBeUndefined();
		expect((await post("info", refused)).body).toEqual({
			sandbox: { id: refused.id, externalId: "task", status: "destroyed" },
		});
		expect(await refusals()).toHaveLength(1);

		const never = await binding(BINDING_BEFORE_DELETION_STATE, {
			...project,
			externalId: "never",
		});
		expect(await never.destroy()).toBeUndefined();
	});

	test("today's binding: destroy() still resolves without a value", async () => {
		const sandbox = await createSandbox(await createProject());
		const client = await binding(SANDBOX_RUNTIME_CODE, sandbox);
		expect(await client.destroy()).toBeUndefined();
	});

	test("a second destroy() says refused as well and asks nobody", async () => {
		const sandbox = await createSandbox(await createProject());
		await post("destroy", sandbox);
		boat.requests.length = 0;
		expect((await post("destroy", sandbox)).body).toEqual({
			ok: true,
			deletion: "refused",
		});
		expect(boat.requests).toEqual([]);
	});

	test("a failed stop is the original error; nothing is recorded or changed", async () => {
		const sandbox = await createSandbox(await createProject());
		const before = await readRow(sandbox.id);
		boat.behaviour.stopAnswer = { status: 500 };
		await expect(
			service.manager.destroy({ ...sandbox, bindingName: "SANDBOX" }),
		).rejects.toMatchObject({ response: { status: 403 } });
		expect((await post("destroy", sandbox)).status).toBe(500);
		expect(await refusals()).toEqual([]);
		expect(await readRow(sandbox.id)).toEqual(before);
	});

	test.each([
		{ status: 403, code: "forbidden" },
		{ status: 403 },
		{ status: 409, code: "api_key_action_forbidden" },
		{ status: 500 },
		"hang" as const,
	])("%j is an error, not a refusal", async (answer) => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
			timeout(answer === "hang" ? Math.min(ms, 300) : ms),
		);
		const sandbox = await createSandbox(await createProject());
		const before = await readRow(sandbox.id);
		boat.behaviour.deleteAnswer = answer;
		expect((await post("destroy", sandbox)).status).toBe(500);
		expect(await refusals()).toEqual([]);
		expect(await readRow(sandbox.id)).toEqual(before);
		expect(boat.machines.get(sandbox.handle)?.state).toBe("ready");
	});

	test("a machine that is gone, and one that Boat takes: accepted, no row", async () => {
		const project = await createProject();
		const gone = await createSandbox(project, { externalId: "gone" });
		boat.machines.delete(gone.handle);
		const accepted = { ok: true, deletion: "accepted" };
		expect((await post("destroy", gone)).body).toEqual(accepted);

		service = await startService("full");
		const taken = await createSandbox(project, { externalId: "taken" });
		expect((await post("destroy", taken)).body).toEqual(accepted);
		expect(boat.machines.has(taken.handle)).toBe(false);
		expect(messages("info")).toContain("Sandbox destroyed");
		expect(await refusals()).toEqual([]);
	});

	test("nothing to delete: none", async () => {
		const project = await createProject();
		const none = { ok: true, deletion: "none" };
		expect(
			(await post("destroy", { ...project, externalId: "never" })).body,
		).toEqual(none);
		const empty = await createSandbox(project, { row: { containerId: null } });
		expect((await post("destroy", empty)).body).toEqual(none);
		expect(deletes()).toEqual([]);
	});

	test("no answer and no error names the provider, the machine or its words", async () => {
		for (const mode of ["production", "development"]) {
			vi.stubEnv("NODE_ENV", mode);
			const project = await createProject();
			const sandbox = await createSandbox(project);
			const client = await binding(SANDBOX_RUNTIME_CODE, sandbox);
			const errors: string[] = [];
			const attempt = async () => {
				await client.destroy().catch((error: unknown) => {
					errors.push(String(error));
				});
			};
			boat.behaviour.stopAnswer = { status: 500 };
			await attempt();
			boat.behaviour.stopAnswer = undefined;
			await withoutTable(attempt);
			expect(errors).toHaveLength(2);
			expect(errors[1]).not.toMatch(/boat/i);
			await post("destroy", sandbox);
			await post("deletion-state", sandbox);
			for (const text of [...answers, ...errors]) {
				expect(text).not.toContain(PROVIDER_TEXT);
				expect(text).not.toContain(sandbox.handle);
				expect(text).not.toContain(STATIC_TOKEN);
				expect(text).not.toMatch(/deleted/i);
			}
			for (const text of answers) {
				expect(text).not.toMatch(/boat.dev|api_key/i);
			}
		}
	});
});

/** As between the start of this service and the API's next migration. */
async function withoutTable(run: () => Promise<void>) {
	const { db, sql } = service;
	await db.execute(sql`ALTER TABLE sandbox_deletion_refusal RENAME TO hidden`);
	try {
		await run();
	} finally {
		await db.execute(
			sql`ALTER TABLE hidden RENAME TO sandbox_deletion_refusal`,
		);
	}
}

describe("a refusal that can't be recorded", () => {
	test("before the migration only a refused deletion notices, and works later", async () => {
		const project = await createProject();
		const sandbox = await createSandbox(project);
		const before = await readRow(sandbox.id);
		await withoutTable(async () => {
			expect((await post("destroy", sandbox)).status).toBe(500);
			expect(await readRow(sandbox.id)).toEqual(before);
			expect(claimsOfDeletion()).toEqual([]);
			expect((await post("deletion-state", sandbox)).body).toEqual({
				state: "none",
			});

			logs.length = 0;
			expect(await service.job()).toBe(0);
			expect(messages("warn")).toHaveLength(1);
			expect(messages("error")).toEqual([]);

			logs.length = 0;
			const allowed = await startService("full");
			const other = await createSandbox(project, { externalId: "other" });
			expect(
				(await post("destroy", other, STATIC_TOKEN, allowed)).body,
			).toEqual({ ok: true, deletion: "accepted" });
			addMachine("bx_orphan", "ploy-sbx-orphan");
			expect(await allowed.sweep()).toBe(1);
			expect(messages("warn")).toEqual([]);
			expect(messages("error")).toEqual([]);
		});
		expect((await post("destroy", sandbox)).body).toEqual({
			ok: true,
			deletion: "refused",
		});
		expect(await refusals()).toHaveLength(1);
	});

	test("a failed write fails the call, and a second call works", async () => {
		const { db, sql } = service;
		const sandbox = await createSandbox(await createProject());
		const before = await readRow(sandbox.id);
		await db.execute(
			sql`ALTER TABLE sandbox_deletion_refusal ADD CONSTRAINT blocked CHECK (false) NOT VALID`,
		);
		try {
			expect((await post("destroy", sandbox)).status).toBe(500);
			expect(await readRow(sandbox.id)).toEqual(before);
		} finally {
			await db.execute(
				sql`ALTER TABLE sandbox_deletion_refusal DROP CONSTRAINT blocked`,
			);
		}
		expect((await post("destroy", sandbox)).body.deletion).toBe("refused");
		expect(await refusals()).toHaveLength(1);
	});
});

describe("refused elsewhere", () => {
	test("on a failed launch: one row", async () => {
		const { BoatRuntime } = await import("./boat-runtime.js");
		const runtime = new BoatRuntime({
			readyTimeoutMs: 0,
			deletionRefusals: service.deletionRefusals,
		});
		boat.behaviour.createdState = "provisioning";
		await expect(
			runtime.launch({
				id: "launched",
				projectId: "project",
				image: "image",
				volumeName: "volume",
				env: {},
				reserveCreation: async () => "key",
			}),
		).rejects.toThrow("Timed out waiting");
		expect(await refusals()).toMatchObject([
			{ handle: "bx_created1", sandbox_id: "launched" },
		]);
	});

	test("when an unanswered creation is given up: one row, and the answer says so", async () => {
		const project = await createProject();
		const sandbox = await createSandbox(project, {
			externalId: "ploy-build:project:branch",
			row: {
				status: "provisioning" as never,
				containerId: null,
				creationAttempt: {
					version: 1,
					key: "attempt",
					requestHash: "hash",
					createdAt: Date.now() - 3 * HOUR,
					provider: "boat",
					binding: { snapshotId: null, profile: null },
					policyKey: null,
					allocatedHandle: null,
					named: true,
				},
			},
		});
		expect((await post("destroy", sandbox)).body).toEqual({
			ok: true,
			deletion: "refused",
		});
		expect(await refusals()).toMatchObject([
			{ handle: sandbox.handle, sandbox_id: sandbox.id },
		]);
		expect(claimsOfDeletion()).toEqual([]);
	});

	test("in the hourly sweep: one row, not counted, and left to the job from then on", async () => {
		addMachine("bx_orphan", "ploy-sbx-orphan");
		boat.machines.get("bx_orphan")!.state = "archived";
		expect(await service.sweep()).toBe(0);
		expect(await refusals()).toMatchObject([
			{ handle: "bx_orphan", sandbox_id: "orphan", resolved_at: null },
		]);
		expect(claimsOfDeletion()).toEqual([]);
		expect(messages("info")).toEqual([
			"Orphaned Boat sandbox stopped, deletion refused",
		]);
		boat.requests.length = 0;
		addMachine("bx_second", "ploy-sbx-second");
		expect(await service.sweep()).toBe(0);
		expect(deletes()).toEqual(["bx_second"]);
	});

	test("in the cleanup of a deleted project: no success, and the row outlives it", async () => {
		const project = await createProject();
		const sandbox = await createSandbox(project);
		const { db, sql } = service;
		await db.execute(
			sql`UPDATE project SET status = 'deleted' WHERE id = ${project.projectId}`,
		);
		expect(await service.sweepDeleted()).toBe(0);
		expect(claimsOfDeletion()).toEqual([]);
		await db.execute(sql`DELETE FROM project WHERE id = ${project.projectId}`);
		expect(await readRow(sandbox.id)).toBeUndefined();
		expect(await refusals()).toMatchObject([
			{ handle: sandbox.handle, sandbox_id: sandbox.id },
		]);
	});
});

describe("the job that tries again", () => {
	const refuse = async (
		project: Project,
		externalId: string,
		name?: string,
	) => {
		const sandbox = await createSandbox(project, { externalId, name });
		expect((await post("destroy", sandbox)).body.deletion).toBe("refused");
		return sandbox;
	};

	test("a key that may delete: exactly these machines, with nothing but a delete", async () => {
		const start = Date.now() - 3 * HOUR;
		setClock(start);
		const project = await createProject();
		const named = await refuse(project, "named");
		const unnamed = await refuse(project, "unnamed", "");
		const doomed = await createProject();
		const orphaned = await refuse(doomed, "orphaned");
		await service.db.execute(
			service.sql`DELETE FROM project WHERE id = ${doomed.projectId}`,
		);
		addMachine("bx_foreign", "someone-else");
		addMachine("bx_other", "ploy-sbx-other");
		const live = await createSandbox(project, { externalId: "live" });

		service = await startService("full");
		boat.requests.length = 0;
		logs.length = 0;
		setClock(start + HOUR - 1);
		expect(await service.job()).toBe(0);
		expect(boat.requests).toEqual([]);

		setClock(start + HOUR + MINUTE);
		expect(await service.job()).toBe(3);
		const handles = [named, unnamed, orphaned].map(({ handle }) => handle);
		expect(boat.requests.map(({ method }) => method)).toEqual(
			handles.map(() => "DELETE"),
		);
		expect(deletes().sort()).toEqual([...handles].sort());
		expect([...boat.machines.keys()].sort()).toEqual(
			["bx_foreign", "bx_other", live.handle].sort(),
		);
		for (const row of await refusals()) {
			expect(row).toMatchObject({ resolution: "accepted" });
			expect(row.refused_at.getTime()).toBeLessThan(row.resolved_at!.getTime());
		}
		expect((await post("deletion-state", named)).body).toEqual({
			state: "accepted",
		});
		expect(messages("warn")).toEqual([]);

		boat.requests.length = 0;
		setClock(start + 3 * HOUR);
		expect(await service.job()).toBe(0);
		expect(boat.requests).toEqual([]);
	});

	test("a new key that may delete only its own machines is still refused", async () => {
		const start = Date.now() - 3 * HOUR;
		setClock(start);
		const sandbox = await refuse(await createProject(), "task");
		const [before] = await refusals();
		service = await startService("own");
		setClock(start + HOUR);
		expect(await service.job()).toBe(0);
		expect(deletes().at(-1)).toBe(sandbox.handle);
		expect(await refusals()).toEqual([
			{ ...before, last_tried_at: new Date(start + HOUR) },
		]);
		expect((await post("deletion-state", sandbox)).body).toEqual({
			state: "refused",
			refusedSince: start,
		});
	});

	test("404 settles it as not found; another failure leaves it open with a warning", async () => {
		const start = Date.now() - 4 * HOUR;
		setClock(start);
		const project = await createProject();
		const sandbox = await refuse(project, "task");
		logs.length = 0;
		boat.behaviour.deleteAnswer = { status: 500 };
		setClock(start + HOUR);
		expect(await service.job()).toBe(0);
		expect(logs).toMatchObject([{ level: "warn" }]);
		expect(await refusals()).toMatchObject([
			{ resolved_at: null, last_tried_at: new Date(start + HOUR) },
		]);
		boat.behaviour.deleteAnswer = undefined;
		boat.machines.delete(sandbox.handle);
		setClock(start + 2 * HOUR);
		expect(await service.job()).toBe(1);
		expect(await refusals()).toMatchObject([{ resolution: "not_found" }]);
	});

	test("a machine that a sandbox uses is left alone, with a warning", async () => {
		const start = Date.now() - 48 * HOUR;
		setClock(start);
		const project = await createProject();
		const used = await refuse(project, "used");
		const { db, eq, tables } = {
			...service,
			eq: (await import("@meetploy/db")).eq,
		};
		await db
			.update(tables.sandbox)
			.set({ status: "sleeping" as never, containerId: used.handle })
			.where(eq(tables.sandbox.id, used.id));
		service = await startService("full");
		boat.requests.length = 0;
		logs.length = 0;
		setClock(start + 25 * HOUR);
		expect(await service.job()).toBe(0);
		expect(boat.requests).toEqual([]);
		expect(messages("warn")).toEqual([
			"Refused sandbox deletion not tried again: the machine is in use",
		]);
		// People delete the machines that the alarm lists.
		expect(logs.filter((entry) => entry.level === "error")).toMatchObject([
			{ message: ALARM, data: { count: 1, machineIds: [] } },
		]);
		// Its own deletion goes through later and settles the old refusal at once.
		expect((await post("destroy", used)).body.deletion).toBe("accepted");
		expect(await refusals()).toMatchObject([{ resolution: "accepted" }]);
	});

	test("a sandbox that was started again keeps its new machine", async () => {
		const start = Date.now() - 3 * HOUR;
		setClock(start);
		const sandbox = await refuse(await createProject(), "task");
		service = await startService("full");
		expect((await post("launch", sandbox)).status).toBe(200);
		const row = await readRow(sandbox.id);
		expect(row).toMatchObject({ id: sandbox.id, status: "running" });
		expect(row!.containerId).not.toBe(sandbox.handle);
		expect((await post("deletion-state", sandbox)).body).toEqual({
			state: "refused",
			refusedSince: start,
		});
		boat.requests.length = 0;
		setClock(start + HOUR);
		expect(await service.job()).toBe(1);
		expect(deletes()).toEqual([sandbox.handle]);
		expect(boat.requests).toHaveLength(1);
		expect(await readRow(sandbox.id)).toEqual(row);
		expect((await post("deletion-state", sandbox)).body).toEqual({
			state: "none",
		});
	});

	test("a later deletion that goes through counts, though an earlier machine is still refused", async () => {
		const sandbox = await refuse(await createProject(), "task");
		service = await startService("own");
		expect((await post("launch", sandbox)).status).toBe(200);
		const { containerId } = (await readRow(sandbox.id))!;
		logs.length = 0;
		boat.requests.length = 0;
		expect((await post("destroy", sandbox)).body).toEqual({
			ok: true,
			deletion: "refused",
		});
		expect(deletes()).toEqual([containerId]);
		expect(messages("info")).toContain("Sandbox destroyed");
		expect(messages("info")).not.toContain("Sandbox stopped, deletion refused");
		expect(await refusals()).toMatchObject([
			{ handle: sandbox.handle, resolved_at: null },
		]);
	});

	test("stops as soon as another instance has the lock", async () => {
		const start = Date.now() - 48 * HOUR;
		setClock(start);
		const project = await createProject();
		await refuse(project, "one");
		await refuse(project, "two");
		setClock(start + 25 * HOUR);
		boat.requests.length = 0;
		const { db, runtime, sql } = service;
		const original = runtime.requestDeletion.bind(runtime);
		vi.spyOn(runtime, "requestDeletion").mockImplementation(async (handle) => {
			await db.execute(
				sql`UPDATE lock SET owner = 'other' WHERE key = 'sandbox:refused-deletions'`,
			);
			return await original(handle);
		});
		try {
			await service.job();
			expect(deletes()).toHaveLength(1);
			expect(messages("error")).toEqual([]);
		} finally {
			await db.execute(
				sql`DELETE FROM lock WHERE key = 'sandbox:refused-deletions'`,
			);
		}
	});

	test("an alarm that could not be noted down comes again", async () => {
		const start = Date.now() - 48 * HOUR;
		setClock(start);
		await refuse(await createProject(), "task");
		setClock(start + 25 * HOUR);
		const { db, sql } = service;
		await db.execute(
			sql`ALTER TABLE sandbox_deletion_refusal ADD CONSTRAINT unreported CHECK (reported_at IS NULL)`,
		);
		await expect(service.job()).rejects.toThrow();
		expect(messages("error")).toEqual([ALARM]);
		await db.execute(
			sql`ALTER TABLE sandbox_deletion_refusal DROP CONSTRAINT unreported`,
		);
		await service.job();
		await service.job();
		expect(messages("error")).toEqual([ALARM, ALARM]);
	});

	test("refused again later keeps the time of the first refusal", async () => {
		const start = Date.now() - 3 * HOUR;
		setClock(start);
		addMachine("bx_orphan", "ploy-sbx-orphan");
		await service.sweep();
		await service.deletionRefusals.resolve("bx_orphan", "not_found");
		setClock(start + HOUR);
		await service.sweep();
		expect(await refusals()).toMatchObject([
			{
				refused_at: new Date(start),
				last_tried_at: new Date(start + HOUR),
				resolved_at: null,
				resolution: null,
			},
		]);
	});

	test("50 per run, those that waited longest first, an hour between two tries", async () => {
		const start = Date.now() - 6 * HOUR;
		const { db, tables } = service;
		await db.insert(tables.sandboxDeletionRefusal).values(
			Array.from({ length: 60 }, (_, index) => ({
				provider: "boat",
				handle: `bx_${String(index).padStart(2, "0")}`,
				sandboxId: `record-${String(index)}`,
				refusedAt: new Date(start),
				lastTriedAt: new Date(start - index),
			})),
		);
		for (let index = 0; index < 60; index++) {
			addMachine(`bx_${String(index).padStart(2, "0")}`, "");
		}
		setClock(start + HOUR);
		await service.job();
		const first = deletes();
		expect(first).toHaveLength(50);
		expect(first.slice(0, 2)).toEqual(["bx_59", "bx_58"]);
		await service.job();
		expect(deletes()).toHaveLength(60);
		expect(new Set(deletes()).size).toBe(60);
		await service.job();
		expect(deletes()).toHaveLength(60);
		setClock(start + 2 * HOUR);
		await service.job();
		expect(deletes()).toHaveLength(110);
	});

	test("one alarm a day for all of them, across restarts and instances", async () => {
		const start = Date.now() - 96 * HOUR;
		setClock(start);
		const project = await createProject();
		const sandboxes = [
			await refuse(project, "one"),
			await refuse(project, "two"),
			await refuse(project, "three"),
		];
		const alarms = () => logs.filter((entry) => entry.level === "error");
		setClock(start + 24 * HOUR - MINUTE);
		await service.job();
		expect(alarms()).toEqual([]);

		setClock(start + 24 * HOUR);
		await service.job();
		expect(alarms()).toMatchObject([
			{
				message: ALARM,
				data: { count: 3, oldestRefusedAt: new Date(start).toISOString() },
			},
		]);
		expect([...(alarms()[0].data!.machineIds as string[])].sort()).toEqual(
			sandboxes.map(({ handle }) => handle).sort(),
		);

		const second = await startService();
		for (let hour = 25; hour < 48; hour++) {
			setClock(start + hour * HOUR);
			await Promise.all([service.job(), second.job()]);
		}
		expect(alarms()).toHaveLength(1);

		setClock(start + 48 * HOUR);
		await Promise.all([service.job(), second.job()]);
		await second.job();
		expect(alarms()).toHaveLength(2);

		const allowed = await startService("full");
		setClock(start + 72 * HOUR);
		expect(await allowed.job()).toBe(3);
		setClock(start + 95 * HOUR);
		await allowed.job();
		expect(alarms()).toHaveLength(2);
	});

	test("the alarm lists 20 machines at most and counts all", async () => {
		const start = Date.now() - 48 * HOUR;
		const { db, tables } = service;
		await db.insert(tables.sandboxDeletionRefusal).values(
			Array.from({ length: 25 }, (_, index) => ({
				provider: "boat",
				handle: `bx_${String(index)}`,
				sandboxId: "record",
				refusedAt: new Date(start + index),
				lastTriedAt: new Date(),
			})),
		);
		await service.job();
		const [alarm] = logs.filter((entry) => entry.level === "error");
		expect(alarm.data).toMatchObject({ count: 25 });
		expect(alarm.data!.machineIds).toHaveLength(20);
	});
});

describe("env.<binding>.get(id).deletionState()", () => {
	const ask = async (sandbox: Project & { externalId: string }) =>
		await (
			await binding(SANDBOX_RUNTIME_CODE, sandbox)
		).deletionState!();

	test("answers from Ploy's data: no lock, no question to Boat, no use", async () => {
		const project = await createProject();
		const refused = await createSandbox(project, { externalId: "refused" });
		const taken = await createSandbox(project, { externalId: "taken" });
		const live = await createSandbox(project, { externalId: "live" });
		const expired = await createSandbox(project, {
			externalId: "expired",
			row: {
				status: "destroyed" as never,
				containerId: null,
				destroyedReason: "provider_missing",
			},
		});
		const leased = await createSandbox(project, {
			externalId: "leased",
			row: {
				status: "destroyed" as never,
				containerId: null,
				protectedLease: { leaseId: "lease" },
			},
		});
		boat.machines.delete(taken.handle);
		const before = Date.now();
		await post("destroy", refused);
		await post("destroy", taken);
		const { acquireLock, releaseLock } = await import("@meetploy/db");
		const all = [refused, taken, live, expired, leased];
		const locks = await Promise.all(
			all.map(async ({ projectId, externalId }) => {
				const key = JSON.stringify(["sandbox", projectId, externalId]);
				return { key, owner: (await acquireLock(key))! };
			}),
		);
		const rows = await Promise.all(all.map(({ id }) => readRow(id)));
		boat.requests.length = 0;

		const { state, refusedSince } = await ask(refused);
		expect(state).toBe("refused");
		expect(refusedSince).toBeGreaterThanOrEqual(before);
		expect(refusedSince).toBeLessThanOrEqual(Date.now());
		expect(await ask(taken)).toEqual({ state: "accepted" });
		expect(await ask(live)).toEqual({ state: "none" });
		expect(await ask(expired)).toEqual({ state: "none" });
		expect(await ask(leased)).toEqual({ state: "none" });
		expect(await ask({ ...project, externalId: "never" })).toEqual({
			state: "none",
		});

		expect(boat.requests).toEqual([]);
		expect(await Promise.all(all.map(({ id }) => readRow(id)))).toEqual(rows);
		for (const { key, owner } of locks) {
			await releaseLock(key, owner);
		}
	});

	test("only a caller of this project gets an answer", async () => {
		const project = await createProject();
		const sandbox = await createSandbox(project);
		await post("destroy", sandbox);
		const status = async (token: string, externalId = "task") =>
			(await post("deletion-state", { ...project, externalId }, token)).status;
		const signed = await createSandboxToken(
			project.organizationId,
			project.projectId,
		);
		expect(await status(signed)).toBe(200);
		expect(await status("")).toBe(401);
		expect(await status("forged.token")).toBe(401);
		expect(await status(signed, "_ploy:private-execution:v2:x")).toBe(401);
		expect(await status(STATIC_TOKEN, "_ploy:private-execution:v2:x")).toBe(
			401,
		);
		expect(await status(signed, "ploy-build:project:branch")).toBe(401);
		// The body names this project; only the signed one counts.
		const other = await createProject();
		expect(
			await post(
				"deletion-state",
				sandbox,
				await createSandboxToken(other.organizationId, other.projectId),
			),
		).toEqual({ status: 200, body: { state: "none" } });
	});

	test("an older service is told apart from an answer", async () => {
		const sandbox = await createSandbox(await createProject());
		const older = new Hono();
		for (const { method, path, handler } of service.app.routes) {
			if (!path.endsWith("/deletion-state")) {
				older.on(method, path, handler);
			}
		}
		const client = await binding(SANDBOX_RUNTIME_CODE, sandbox, older);
		expect((await client.inspect()).state).toBe("running");
		await expect(client.deletionState!()).rejects.toMatchObject({
			code: "unsupported",
		});
	});
});
