import { randomUUID } from "node:crypto";

import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import {
	db,
	eq,
	OrganizationRole,
	RepositoryProvider,
	sql,
	tables,
} from "@meetploy/db";

import { projects } from "./projects.js";

import type { ServerTypes } from "@/vars.js";

type Writer = Pick<typeof db, "insert">;

const userId = randomUUID();
const organizationIds = [randomUUID(), randomUUID(), randomUUID()];
const [organizationId, target, otherTarget] = organizationIds;
let projectId: string;

const app = new OpenAPIHono<ServerTypes>();
app.use("*", async (c, next) => {
	c.set("user", { id: userId } as ServerTypes["Variables"]["user"]);
	await next();
});
app.route("/projects", projects);
app.onError((error, c) =>
	error instanceof HTTPException
		? c.json({ message: error.message }, error.status)
		: c.json({ message: String(error) }, 500),
);

async function move(to: string) {
	const response = await app.request(`/projects/${projectId}/move`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ organizationId: to }),
	});
	const { message } = (await response.json()) as { message: string };
	return { status: response.status, message };
}

async function currentOrganization() {
	const project = await db.query.project.findFirst({
		where: { id: { eq: projectId } },
	});
	return project?.organizationId;
}

const waitForMove = async () => {
	await vi.waitFor(async () => {
		const { rows } = await db.execute(
			sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%"project"%'`,
		);
		expect(rows.length).toBeGreaterThan(0);
	});
};

async function bindDatabase(writer: Writer, auth = false) {
	const id = randomUUID();
	await writer
		.insert(tables.database)
		.values({ id, name: id, organizationId, tursoCloudId: id });
	const binding = { projectId, databaseId: id, bindingName: "DB" };
	if (auth) {
		await writer
			.insert(tables.projectAuthBinding)
			.values({ ...binding, jwtSecret: "secret" });
	} else {
		await writer.insert(tables.projectDatabaseBinding).values(binding);
	}
}

const resource = () => ({ id: randomUUID(), name: "main", organizationId });

const resources: [string, () => Promise<unknown>][] = [
	[
		"databases",
		async () => {
			await bindDatabase(db);
		},
	],
	[
		"sign-in",
		async () => {
			await bindDatabase(db, true);
		},
	],
	[
		"state",
		async () => {
			const row = resource();
			await db.insert(tables.state).values(row);
			await db
				.insert(tables.projectStateBinding)
				.values({ projectId, stateId: row.id, bindingName: "X" });
		},
	],
	[
		"queues",
		async () => {
			const row = resource();
			await db.insert(tables.queue).values(row);
			await db
				.insert(tables.projectQueueBinding)
				.values({ projectId, queueId: row.id, bindingName: "X" });
		},
	],
	[
		"workflows",
		async () => {
			const row = resource();
			await db.insert(tables.workflow).values(row);
			await db
				.insert(tables.projectWorkflowBinding)
				.values({ projectId, workflowId: row.id, bindingName: "X" });
		},
	],
	[
		"timers",
		async () => {
			const row = resource();
			await db.insert(tables.timer).values(row);
			await db
				.insert(tables.projectTimerBinding)
				.values({ projectId, timerId: row.id, bindingName: "X" });
		},
	],
	[
		"caches",
		async () => {
			const row = resource();
			await db.insert(tables.cache).values(row);
			await db
				.insert(tables.projectCacheBinding)
				.values({ projectId, cacheId: row.id, bindingName: "X" });
		},
	],
	[
		"file storage",
		async () => {
			const row = resource();
			await db.insert(tables.fileStorage).values(row);
			await db
				.insert(tables.projectFileStorageBinding)
				.values({ projectId, fileStorageId: row.id, bindingName: "X" });
		},
	],
];

beforeAll(async () => {
	await db.insert(tables.user).values({
		id: userId,
		name: "Mover",
		email: `${userId}@example.com`,
	});
	await db
		.insert(tables.organization)
		.values(organizationIds.map((id) => ({ id, name: "Move" })));
	await db.insert(tables.userOrganization).values(
		organizationIds.map((id) => ({
			userId,
			organizationId: id,
			role: OrganizationRole.OWNER,
		})),
	);
});

beforeEach(async () => {
	projectId = randomUUID();
	await db.insert(tables.project).values({
		id: projectId,
		name: "Move",
		organizationId,
		deploymentUrl: projectId,
	});
});

afterAll(async () => {
	for (const id of organizationIds) {
		await db.delete(tables.organization).where(eq(tables.organization.id, id));
	}
	await db.delete(tables.user).where(eq(tables.user.id, userId));
});

test("moves a project without resources", async () => {
	expect((await move(target)).status).toBe(200);
	expect(await currentOrganization()).toBe(target);
});

test.each(resources)("keeps a project that uses %s", async (name, bind) => {
	await bind();

	const { status, message } = await move(target);

	expect(status).toBe(409);
	expect(message).toContain(`This project uses ${name}.`);
	expect(message).toContain("Create a new project");
	expect(message).toContain("Keep ploy.yaml with its other settings");
	expect(
		message.includes(
			"Remove their migration files in the same change, or the deployment fails and the running version loses its database.",
		),
	).toBe(name === "databases");
	expect(message.includes("permanently deletes")).toBe(name === "sign-in");
	expect(
		message.includes(
			"Messages, workflow runs and timers that are still waiting are not cancelled. They may run later if you add these sections again.",
		),
	).toBe(["queues", "workflows", "timers"].includes(name));
	expect(message).not.toContain("agentSDK");
	expect(message).not.toContain("Copy the code");
	expect(await currentOrganization()).toBe(organizationId);
});

test("says to copy the code of a Ploy Git repository", async () => {
	await bindDatabase(db);
	const id = randomUUID();
	await db.insert(tables.repository).values({
		id,
		provider: RepositoryProvider.PLOY,
		organizationId,
		storageRepoId: id,
		name: "move",
		fullName: `move/${id}`,
		url: "https://example.com",
		cloneUrl: "https://example.com",
		userId,
	});
	await db
		.update(tables.project)
		.set({ repositoryId: id })
		.where(eq(tables.project.id, projectId));

	expect((await move(target)).message).toContain(
		"Copy the code to a repository of that organization first",
	);
});

test("names agentSDK when it added the resources", async () => {
	const row = resource();
	await db.insert(tables.state).values(row);
	await db.insert(tables.projectStateBinding).values({
		projectId,
		stateId: row.id,
		bindingName: "PLOY_AGENT_STATE",
	});

	expect((await move(target)).message).toContain("agentSDK adds state");
});

test("names all resources and moves once they are removed", async () => {
	await bindDatabase(db);
	await bindDatabase(db, true);
	expect((await move(target)).message).toContain("uses databases and sign-in.");

	await db
		.delete(tables.projectDatabaseBinding)
		.where(eq(tables.projectDatabaseBinding.projectId, projectId));
	await db
		.delete(tables.projectAuthBinding)
		.where(eq(tables.projectAuthBinding.projectId, projectId));

	expect((await move(target)).status).toBe(200);
});

test("waits for a binding that is being added", async () => {
	let moving: ReturnType<typeof move> | undefined;

	await db.transaction(async (tx) => {
		await bindDatabase(tx);
		moving = move(target);
		await waitForMove();
	});

	expect((await moving)?.status).toBe(409);
	expect(await currentOrganization()).toBe(organizationId);
});

test("moves a project once when two moves overlap", async () => {
	let moves: ReturnType<typeof move>[] = [];

	await db.transaction(async (tx) => {
		await tx
			.select()
			.from(tables.project)
			.where(eq(tables.project.id, projectId))
			.for("update");
		moves = [move(target), move(otherTarget)];
		await waitForMove();
		await new Promise((resolve) => setTimeout(resolve, 200));
	});

	const results = await Promise.all(moves);
	expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
	expect(await currentOrganization()).toBe(
		results[0].status === 200 ? target : otherTarget,
	);
});
