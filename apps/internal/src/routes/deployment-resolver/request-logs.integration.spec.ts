import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import { app } from "@/index.js";

import {
	db,
	DeploymentStatus,
	eq,
	ProjectKind,
	RequestLogs,
	tables,
} from "@meetploy/db";
import { logger, requestLogMode } from "@meetploy/logger";

// The internal API as it runs, against Postgres: a lookup says how the request
// it is made for may be recorded.

const run = randomUUID().slice(0, 8);
const organizationId = `rlr-org-${run}`;
const projects = {
	off: { id: `rlr-off-${run}`, requestLogs: RequestLogs.OFF },
	full: { id: `rlr-full-${run}`, requestLogs: RequestLogs.FULL },
};
type Name = keyof typeof projects;

const host = (name: string) => `${name}.ploy.localtest.me`;
const resolve = async (name: string, query = "") =>
	await app.request(`/deployment-resolver/resolve?url=${host(name)}${query}`);

/** How each line the internal API wrote is finally logged. */
let modes: (() => string)[] = [];

beforeAll(async () => {
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: "Resolver request logs" });
	for (const { id, requestLogs } of Object.values(projects)) {
		await db.insert(tables.project).values({
			id,
			organizationId,
			name: "Resolver request logs",
			kind: ProjectKind.DYNAMIC,
			deploymentUrl: id,
			requestLogs,
		});
		await db.insert(tables.deployment).values({
			id: `${id}-deployment`,
			projectId: id,
			commitSha: "abc123",
			branch: "main",
			sanitizedBranch: "main",
			url: `${id}--abc123`,
			status: DeploymentStatus.SUCCESS,
		});
		await db
			.update(tables.project)
			.set({ latestDeploymentId: `${id}-deployment` })
			.where(eq(tables.project.id, id));
	}
});

beforeEach(() => {
	vi.stubEnv("E2E_TEST", "true");
	modes = [];
	for (const level of ["info", "warn"] as const) {
		vi.spyOn(logger, level).mockImplementation(() => {
			modes.push(AsyncResource.bind(() => requestLogMode()));
		});
	}
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

afterAll(async () => {
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

describe.each(["off", "full"] as const)("a project with %s", (name: Name) => {
	const { id } = projects[name];

	it("decides how our own lines about a lookup are written", async () => {
		const response = await resolve(id);
		expect(await response.json()).toMatchObject({ requestLogs: name });
		expect(modes.length).toBeGreaterThan(0);
		expect(modes.map((mode) => mode())).toEqual(modes.map(() => name));

		modes = [];
		await app.request(
			`/deployment-resolver/runtime/${id}/${id}-deployment?host=${host(id)}`,
		);
		expect(modes.length).toBeGreaterThan(0);
		expect(modes.map((mode) => mode())).toEqual(modes.map(() => name));
	});
});

it("does not name a host that serves nothing", async () => {
	const response = await resolve(`${projects.off.id}---gone`);
	expect(response.status).toBe(404);
	expect(modes.length).toBeGreaterThan(0);
	expect(modes.map((mode) => mode())).toEqual(modes.map(() => "off"));
});

it("does not name a host while it cannot be looked up", async () => {
	vi.spyOn(db.query.project, "findFirst").mockRejectedValue(
		new Error("Postgres is down"),
	);
	const failed: (() => string)[] = [];
	vi.spyOn(logger, "error").mockImplementation(() => {
		failed.push(AsyncResource.bind(() => requestLogMode()));
	});
	expect((await resolve(projects.full.id)).status).toBe(500);
	expect(failed.map((mode) => mode())).toEqual(["off"]);
});
